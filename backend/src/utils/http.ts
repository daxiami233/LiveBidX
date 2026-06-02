import type { NextFunction, Request, Response } from "express";

export function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

export function toInt(value: unknown, fallback = NaN) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : fallback;
}

export const DB_INT_MAX = 2_147_483_647;

export function isDbInt(value: unknown) {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= -DB_INT_MAX
    && value <= DB_INT_MAX;
}

export function isPositiveDbInt(value: unknown) {
  return isDbInt(value) && (value as number) > 0;
}

export function isNonNegativeDbInt(value: unknown) {
  return isDbInt(value) && (value as number) >= 0;
}

export function toDate(value: unknown) {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseTags(value: unknown) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  return String(value ?? "")
    .split(/[，,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}
