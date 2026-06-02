import { Redis } from "ioredis";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

let client: Redis | null = null;
let unavailableLogged = false;
let lastFailedAt = 0;
const reconnectCooldownMs = 2_000;

// 获取 Redis 连接；连接不可用时返回 null，让业务降级到数据库流程。
export async function getRedis() {
  if (client?.status === "ready") return client;

  if (!client) {
    client = new Redis(env.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => Math.min(times * 200, 2_000)
    });

    client.on("error", (error) => {
      if (unavailableLogged) return;
      unavailableLogged = true;
      logger.warn("redis_unavailable", { error });
    });
  }

  try {
    if (client.status === "end") {
      client = null;
      return getRedis();
    }
    if (client.status === "close" && Date.now() - lastFailedAt < reconnectCooldownMs) return null;
    if (client.status !== "ready") await client.connect();
    unavailableLogged = false;
    return client;
  } catch (error) {
    lastFailedAt = Date.now();
    if (!unavailableLogged) {
      unavailableLogged = true;
      logger.warn("redis_connection_failed", { error });
    }
    return null;
  }
}

// 关闭 Redis 连接，用于服务退出时清理资源。
export async function disconnectRedis() {
  if (!client) return;
  client.disconnect();
}
