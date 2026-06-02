import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { EmailVerificationPurpose } from "@prisma/client";
import nodemailer from "nodemailer";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";

const CODE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const EMAIL_SEND_LIMIT = 3;
const IP_SEND_LIMIT = 12;
const EMAIL_VERIFY_FAIL_LIMIT = 5;

const emailSendBuckets = new Map<string, number[]>();
const ipSendBuckets = new Map<string, number[]>();
const emailFailBuckets = new Map<string, number[]>();

export class EmailVerificationError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export function resetEmailVerificationRateLimits() {
  emailSendBuckets.clear();
  ipSendBuckets.clear();
  emailFailBuckets.clear();
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function createCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function hashCode(email: string, purpose: EmailVerificationPurpose, code: string) {
  return createHash("sha256")
    .update(`${normalizeEmail(email)}:${purpose}:${code}:${env.authSecret}`)
    .digest("hex");
}

function safeEqualHash(left: string, right: string) {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function assertRateLimit(bucket: Map<string, number[]>, key: string, limit: number) {
  const now = Date.now();
  const recent = (bucket.get(key) ?? []).filter((time) => now - time < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= limit) {
    bucket.set(key, recent);
    throw new EmailVerificationError("操作过于频繁，请稍后再试", 429);
  }

  recent.push(now);
  bucket.set(key, recent);
}

function purposeText(purpose: EmailVerificationPurpose) {
  return purpose === "REGISTER" ? "注册" : "重置密码";
}

function hasSmtpConfig() {
  return Boolean(env.smtp.host && env.smtp.username && env.smtp.password && env.smtp.from);
}

async function sendVerificationEmail(email: string, purpose: EmailVerificationPurpose, code: string) {
  const text = `你的 LiveBidX ${purposeText(purpose)}验证码是：${code}。验证码 10 分钟内有效。若非本人操作，请忽略此邮件。`;

  if (!hasSmtpConfig()) {
    throw new EmailVerificationError("邮件服务未配置，无法发送验证码", 503);
  }

  const transporter = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.ssl,
    auth: {
      user: env.smtp.username,
      pass: env.smtp.password
    }
  });

  await transporter.sendMail({
    from: env.smtp.from,
    to: email,
    subject: `LiveBidX ${purposeText(purpose)}验证码`,
    text
  });
}

export async function issueEmailVerificationCode(params: {
  email: string;
  purpose: EmailVerificationPurpose;
  ip: string;
  shouldSend?: boolean;
}) {
  if (env.nodeEnv === "production" && !hasSmtpConfig()) {
    throw new EmailVerificationError("邮件服务未配置，无法发送验证码", 503);
  }

  const email = normalizeEmail(params.email);
  assertRateLimit(emailSendBuckets, `${params.purpose}:${email}`, EMAIL_SEND_LIMIT);
  assertRateLimit(ipSendBuckets, `${params.purpose}:${params.ip}`, IP_SEND_LIMIT);

  if (!params.shouldSend) return;

  const code = createCode();
  await prisma.emailVerificationCode.upsert({
    where: { email_purpose: { email, purpose: params.purpose } },
    create: {
      email,
      purpose: params.purpose,
      codeHash: hashCode(email, params.purpose, code),
      expiresAt: new Date(Date.now() + CODE_TTL_MS)
    },
    update: {
      codeHash: hashCode(email, params.purpose, code),
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
      createdAt: new Date()
    }
  });

  await sendVerificationEmail(email, params.purpose, code);
}

export async function verifyEmailCode(emailInput: string, purpose: EmailVerificationPurpose, codeInput: string) {
  const email = normalizeEmail(emailInput);
  const code = codeInput.trim();

  if (!code) {
    throw new EmailVerificationError("请先获取邮箱验证码", 400);
  }

  const verification = await prisma.emailVerificationCode.findUnique({
    where: { email_purpose: { email, purpose } }
  });

  if (!verification) {
    throw new EmailVerificationError("请先获取邮箱验证码", 400);
  }

  if (verification.expiresAt.getTime() <= Date.now()) {
    await prisma.emailVerificationCode.delete({ where: { id: verification.id } }).catch(() => undefined);
    throw new EmailVerificationError("验证码已过期，请重新获取", 400);
  }

  const failKey = `${purpose}:${email}`;
  const expected = hashCode(email, purpose, code);

  if (!safeEqualHash(verification.codeHash, expected)) {
    assertRateLimit(emailFailBuckets, failKey, EMAIL_VERIFY_FAIL_LIMIT);
    throw new EmailVerificationError("验证码不正确", 400);
  }

  emailFailBuckets.delete(failKey);
  await prisma.emailVerificationCode.delete({ where: { id: verification.id } });
}
