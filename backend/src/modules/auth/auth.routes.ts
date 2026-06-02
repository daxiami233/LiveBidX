import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { requireAuth } from "../../middleware/auth.js";
import { hashPassword, verifyPassword } from "../../utils/password.js";
import { createToken } from "../../utils/token.js";
import { clearAuthCacheForUser } from "./authCache.js";
import { EmailVerificationError, issueEmailVerificationCode, verifyEmailCode } from "./emailVerification.service.js";

const router = Router();
type UserRole = "CUSTOMER" | "HOST";
const LOGIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_EMAIL_FAIL_LIMIT = 5;
const LOGIN_IP_FAIL_LIMIT = 30;
const LOGIN_DEVICE_FAIL_LIMIT = 30;
const loginFailBuckets = new Map<string, number[]>();

class LoginRateLimitError extends Error {
  statusCode = 429;

  constructor() {
    super("登录失败次数过多，请稍后再试");
  }
}

function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

function toSafeUser(user: { id: string; nickname: string; email: string; role: UserRole; createdAt: Date }) {
  return {
    id: user.id,
    nickname: user.nickname,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt
  };
}

function getClientIp(req: Request) {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function getDeviceId(req: Request) {
  const header = req.headers["x-device-id"];
  return Array.isArray(header) ? header[0] ?? "unknown" : header || "unknown";
}

function roleMismatchMessage(expectedRole: UserRole) {
  return expectedRole === "HOST" ? "该账号不是商家账号" : "该账号不是用户账号";
}

function recentLoginFailures(key: string) {
  const now = Date.now();
  const recent = (loginFailBuckets.get(key) ?? []).filter((time) => now - time < LOGIN_FAIL_WINDOW_MS);
  loginFailBuckets.set(key, recent);
  return recent;
}

function assertLoginAllowed(email: string, ip: string, deviceId: string) {
  const keys = [`login:email:${email}`, `login:ip:${ip}`, `login:device:${deviceId}`];
  const limits = [LOGIN_EMAIL_FAIL_LIMIT, LOGIN_IP_FAIL_LIMIT, LOGIN_DEVICE_FAIL_LIMIT];
  if (keys.some((key, index) => recentLoginFailures(key).length >= limits[index])) {
    throw new LoginRateLimitError();
  }
}

function recordLoginFailure(email: string, ip: string, deviceId: string) {
  const now = Date.now();
  for (const key of [`login:email:${email}`, `login:ip:${ip}`, `login:device:${deviceId}`]) {
    const recent = recentLoginFailures(key);
    recent.push(now);
    loginFailBuckets.set(key, recent);
  }
}

function clearLoginFailures(email: string) {
  loginFailBuckets.delete(`login:email:${email}`);
}

export function resetLoginRateLimits() {
  loginFailBuckets.clear();
}

async function registerWithRole(req: Request, res: Response, role: UserRole) {
  const { nickname, email, password, code } = req.body as {
    nickname?: string;
    email?: string;
    password?: string;
    code?: string;
  };

  if (!nickname?.trim() || !email?.trim() || !password) {
    res.status(400).json({ message: "请填写完整注册信息" });
    return;
  }

  if (password.length < 6) {
    res.status(400).json({ message: "密码至少 6 位" });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true }
  });

  if (existing) {
    res.status(409).json({ message: "该邮箱已注册，请直接登录" });
    return;
  }

  await verifyEmailCode(normalizedEmail, "REGISTER", code ?? "");

  const { hash, salt } = hashPassword(password);

  try {
    const user = await prisma.user.create({
      data: {
        nickname: nickname.trim(),
        email: normalizedEmail,
        passwordHash: hash,
        passwordSalt: salt,
        role
      },
      select: { id: true, nickname: true, email: true, role: true, tokenVersion: true, createdAt: true }
    });

    res.status(201).json({
      user: toSafeUser(user),
      token: createToken({ userId: user.id, role: user.role, tokenVersion: user.tokenVersion })
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      res.status(409).json({ message: "该邮箱已注册，请直接登录" });
      return;
    }

    throw error;
  }
}

async function loginWithOptionalRole(req: Request, res: Response, expectedRole?: UserRole) {
  const { email, password } = req.body as { email?: string; password?: string };

  if (!email?.trim() || !password) {
    res.status(400).json({ message: "请输入邮箱和密码" });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const ip = getClientIp(req);
  const deviceId = getDeviceId(req);
  assertLoginAllowed(normalizedEmail, ip, deviceId);

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail }
  });

  if (!user) {
    recordLoginFailure(normalizedEmail, ip, deviceId);
    res.status(404).json({ message: "该邮箱未注册" });
    return;
  }

  if (!verifyPassword(password, user.passwordHash, user.passwordSalt)) {
    recordLoginFailure(normalizedEmail, ip, deviceId);
    res.status(401).json({ message: "密码错误" });
    return;
  }

  if (expectedRole && user.role !== expectedRole) {
    recordLoginFailure(normalizedEmail, ip, deviceId);
    res.status(403).json({ message: roleMismatchMessage(expectedRole) });
    return;
  }

  clearLoginFailures(normalizedEmail);
  res.json({
    user: toSafeUser(user),
    token: createToken({ userId: user.id, role: user.role, tokenVersion: user.tokenVersion })
  });
}

router.post("/verification-code", asyncHandler(async (req, res) => {
  const { email, purpose } = req.body as { email?: string; purpose?: "REGISTER" | "RESET_PASSWORD" };

  if (!email?.trim() || !purpose || !["REGISTER", "RESET_PASSWORD"].includes(purpose)) {
    res.status(400).json({ message: "请输入邮箱和验证码用途" });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();

  if (purpose === "REGISTER") {
    const existing = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true }
    });

    if (existing) {
      res.status(409).json({ message: "该邮箱已注册，请直接登录" });
      return;
    }

    await issueEmailVerificationCode({ email: normalizedEmail, purpose, ip: getClientIp(req), shouldSend: true });
    res.json({ message: "验证码已发送，请查收邮箱" });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true }
  });

  await issueEmailVerificationCode({
    email: normalizedEmail,
    purpose,
    ip: getClientIp(req),
    shouldSend: Boolean(user)
  });

  res.json({ message: "如果邮箱已注册，验证码将发送到该邮箱" });
}));

router.post("/register/customer", asyncHandler(async (req, res) => {
  await registerWithRole(req, res, "CUSTOMER");
}));

router.post("/register/host", asyncHandler(async (req, res) => {
  await registerWithRole(req, res, "HOST");
}));

router.post("/register", asyncHandler(async (req, res) => {
  const { role } = req.body as { role?: unknown };
  if (role && role !== "CUSTOMER") {
    res.status(400).json({ message: "请使用商家端注册入口" });
    return;
  }

  await registerWithRole(req, res, "CUSTOMER");
}));

router.post("/login/customer", asyncHandler(async (req, res) => {
  await loginWithOptionalRole(req, res, "CUSTOMER");
}));

router.post("/login/host", asyncHandler(async (req, res) => {
  await loginWithOptionalRole(req, res, "HOST");
}));

router.post("/login", asyncHandler(async (req, res) => {
  await loginWithOptionalRole(req, res);
}));

router.post("/reset-password", asyncHandler(async (req, res) => {
  const { email, code, password } = req.body as { email?: string; code?: string; password?: string };

  if (!email?.trim() || !code?.trim() || !password) {
    res.status(400).json({ message: "请填写邮箱、验证码和新密码" });
    return;
  }

  if (password.length < 6) {
    res.status(400).json({ message: "密码至少 6 位" });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true }
  });

  if (!user) {
    res.status(400).json({ message: "账号不存在或验证码无效" });
    return;
  }

  await verifyEmailCode(normalizedEmail, "RESET_PASSWORD", code);

  const { hash, salt } = hashPassword(password);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: hash,
      passwordSalt: salt,
      tokenVersion: { increment: 1 }
    }
  });
  clearAuthCacheForUser(user.id);

  res.json({ message: "密码已重置，请重新登录" });
}));

router.get("/me", requireAuth, (_req, res) => {
  res.json({ user: res.locals.user });
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof LoginRateLimitError) {
    res.status(error.statusCode).json({ message: error.message });
    return;
  }

  if (error instanceof EmailVerificationError) {
    res.status(error.status).json({ message: error.message });
    return;
  }

  next(error);
});

export default router;
