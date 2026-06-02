import { getRedis } from "../../config/redis.js";

export const liveHallCacheKey = "mobile:live-rooms:v2";
export const liveHallCacheTtlSeconds = 5;

export async function clearMobileLiveHallCache() {
  const redis = await getRedis();
  if (!redis) return;
  await redis.del(liveHallCacheKey).catch(() => undefined);
}
