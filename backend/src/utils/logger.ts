import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { env } from "../config/env.js";

type LogLevel = "debug" | "info" | "warn" | "error";

type LogFields = Record<string, unknown>;

const levelWeight: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

const configuredLevel = isLogLevel(env.logLevel) ? env.logLevel : "info";
const logDir = path.resolve(process.cwd(), env.logDir);

let currentDate = "";
let stream: ReturnType<typeof createWriteStream> | null = null;

function isLogLevel(value: string): value is LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getStream() {
  const date = todayKey();
  if (stream && currentDate === date) return stream;

  if (stream) {
    stream.end();
    stream = null;
  }

  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true });
  }

  currentDate = date;
  stream = createWriteStream(path.join(logDir, `livebidx-${date}.log`), { flags: "a" });
  stream.on("error", () => undefined);
  return stream;
}

function normalizeError(error: unknown) {
  if (!(error instanceof Error)) return error;
  return {
    name: error.name,
    message: error.message,
    stack: error.stack
  };
}

function isSensitiveKey(key: string) {
  const lowerKey = key.toLowerCase();
  if (
    lowerKey.includes("password")
    || lowerKey.includes("token")
    || lowerKey.includes("secret")
    || lowerKey.includes("authorization")
    || lowerKey.includes("cookie")
  ) {
    return true;
  }

  return lowerKey === "code"
    || lowerKey === "verificationcode"
    || lowerKey === "emailcode"
    || lowerKey === "resetcode"
    || lowerKey.endsWith("verificationcode");
}

function sanitize(value: unknown): unknown {
  if (value instanceof Error) return normalizeError(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;

  const sanitized: LogFields = {};
  for (const [key, entry] of Object.entries(value as LogFields)) {
    if (isSensitiveKey(key)) {
      sanitized[key] = "[REDACTED]";
      continue;
    }

    sanitized[key] = sanitize(entry);
  }

  return sanitized;
}

function write(level: LogLevel, message: string, fields: LogFields = {}) {
  if (levelWeight[level] < levelWeight[configuredLevel]) return;
  const sanitizedFields = sanitize(fields) as LogFields;

  const entry = {
    time: new Date().toISOString(),
    level,
    message,
    service: "livebidx-backend",
    env: env.nodeEnv,
    ...sanitizedFields
  };

  getStream().write(`${JSON.stringify(entry)}\n`);
}

export const logger = {
  debug: (message: string, fields?: LogFields) => write("debug", message, fields),
  info: (message: string, fields?: LogFields) => write("info", message, fields),
  warn: (message: string, fields?: LogFields) => write("warn", message, fields),
  error: (message: string, fields?: LogFields) => write("error", message, fields)
};

export function closeLogger() {
  stream?.end();
  stream = null;
}
