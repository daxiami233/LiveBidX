import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../utils/logger.js";

function headerValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function clientIp(req: Request) {
  return req.ip || req.socket.remoteAddress || "unknown";
}

export function requestLogger(req: Request, res: Response, next: NextFunction) {
  const requestId = headerValue(req.headers["x-request-id"]) || randomUUID();
  const startedAt = process.hrtime.bigint();

  res.locals.requestId = requestId;
  res.setHeader("x-request-id", requestId);

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const user = res.locals.user;
    const statusCode = res.statusCode;
    const level = statusCode >= 500 ? "error" : statusCode >= 400 ? "warn" : "info";

    logger[level]("http_request", {
      requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode,
      durationMs: Math.round(durationMs),
      ip: clientIp(req),
      userAgent: req.headers["user-agent"],
      deviceId: headerValue(req.headers["x-device-id"]),
      userId: user?.id,
      role: user?.role
    });
  });

  next();
}
