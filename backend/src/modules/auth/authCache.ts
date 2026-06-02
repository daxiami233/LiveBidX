import type { UserRole } from "@prisma/client";
import { env } from "../../config/env.js";

export type CachedAuthUser = {
  id: string;
  nickname: string;
  email: string;
  role: UserRole;
  tokenVersion: number;
  createdAt?: Date;
};

const cache = new Map<string, { expiresAt: number; user: CachedAuthUser }>();

function ttlMs() {
  return Math.max(0, env.authCacheTtlSeconds) * 1000;
}

export function readAuthCache(key: string) {
  const ttl = ttlMs();
  if (!ttl) return null;

  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }

  return entry.user;
}

export function writeAuthCache(key: string, user: CachedAuthUser) {
  const ttl = ttlMs();
  if (!ttl) return;
  cache.set(key, { user, expiresAt: Date.now() + ttl });
}

export function clearAuthCacheForUser(userId: string) {
  cache.delete(userId);
}

export function clearAuthCache() {
  cache.clear();
}
