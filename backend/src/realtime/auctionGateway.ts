import type { Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "socket.io";
import { prisma } from "../config/prisma.js";
import { getRedis } from "../config/redis.js";
import { env } from "../config/env.js";
import { verifyToken } from "../utils/token.js";
import { AuctionExpiredError, placeAuctionBid, settleExpiredAuction } from "../modules/auction/auction.service.js";
import { productSummarySelect } from "../modules/product/product.select.js";
import { readAuthCache, writeAuthCache } from "../modules/auth/authCache.js";
import { clearMobileLiveHallCache } from "../modules/mobile/liveHallCache.js";
import { logger } from "../utils/logger.js";

type SafeUser = {
  id: string;
  nickname: string;
  email: string;
  role: "CUSTOMER" | "HOST";
};

type SocketData = {
  user: SafeUser;
  clientIp: string;
  deviceId: string;
  auctions: Set<string>;
  viewerAuctions: Set<string>;
  liveSessions: Set<string>;
  viewerLiveSessions: Set<string>;
  hostDashboardJoined: boolean;
};

let io: Server | null = null;
const viewerFallback = new Map<string, Set<string>>();
const liveViewerFallback = new Map<string, Set<string>>();
const liveHostFallback = new Map<string, string>();
const hostDashboardSockets = new Map<string, Set<string>>();
const eventRateLimits = new Map<string, number[]>();
let liveAuctionsBroadcastTimer: NodeJS.Timeout | null = null;
let liveAuctionsBroadcastInFlight = false;

export class RateLimitError extends Error {
  statusCode = 429;

  constructor(message: string) {
    super(message);
  }
}

// 生成某场竞拍对应的 Socket.IO 房间名。
function roomName(auctionId: string) {
  return `auction:${auctionId}`;
}

function hostLiveRoom(hostId: string) {
  return `host:${hostId}:lives`;
}

function liveSessionRoom(liveSessionId: string) {
  return `live:${liveSessionId}`;
}

// 生成在线人数集合中的普通用户成员 ID。
function viewerMember(socketId: string) {
  return `CUSTOMER:${socketId}`;
}

// 判断 Redis 在线人数集合中的成员是否是普通用户。
function isCustomerViewer(member: string) {
  return member.startsWith("CUSTOMER:");
}

function getSocketRoomSize(room: string) {
  return io?.sockets.adapter.rooms.get(room)?.size ?? 0;
}

export function assertRateLimit(key: string, limit: number, windowMs: number, message: string) {
  const now = Date.now();
  const recent = (eventRateLimits.get(key) ?? []).filter((time) => now - time < windowMs);
  if (recent.length >= limit) {
    eventRateLimits.set(key, recent);
    throw new RateLimitError(message);
  }
  recent.push(now);
  eventRateLimits.set(key, recent);
}

export function resetRateLimits() {
  eventRateLimits.clear();
}

function toPublicAuctionDto(auction: any) {
  if (!auction) return null;
  const { order, ...rest } = auction;
  return {
    ...rest,
    bidCount: auction._count?.bids ?? auction.bids?.length ?? auction.bidCount ?? 0,
    bids: auction.bids ?? undefined,
    _count: undefined
  };
}

function toRealtimeAuctionDto(auction: any) {
  if (!auction) return null;
  return {
    id: auction.id,
    productId: auction.productId,
    hostId: auction.hostId,
    liveSessionId: auction.liveSessionId,
    status: auction.status,
    createdAt: auction.createdAt,
    updatedAt: auction.updatedAt,
    startPrice: auction.startPrice,
    currentPrice: auction.currentPrice,
    minIncrement: auction.minIncrement,
    capPrice: auction.capPrice,
    autoExtendSec: auction.autoExtendSec,
    deposit: auction.deposit,
    startTime: auction.startTime,
    endTime: auction.endTime,
    highestBidderId: auction.highestBidderId,
    highestBidder: auction.highestBidder ?? null,
    bidCount: auction._count?.bids ?? auction.bids?.length ?? auction.bidCount ?? 0,
    bids: auction.bids ?? undefined,
    order: auction.order ? { id: auction.order.id, buyerId: auction.order.buyerId, status: auction.order.status } : undefined
  };
}

// 查询所有正在直播的竞拍，用于推送直播大厅。
async function getLiveAuctions() {
  const auctions = await prisma.auction.findMany({
    where: { status: "RUNNING" },
    orderBy: { createdAt: "desc" },
    take: 80,
    include: {
      product: { select: productSummarySelect },
      host: { select: { id: true, nickname: true } },
      highestBidder: { select: { id: true, nickname: true } },
      _count: { select: { bids: true } }
    }
  });

  return auctions.map(toPublicAuctionDto);
}

async function getHostLiveSessions(hostId: string) {
  return prisma.liveSession.findMany({
    where: { hostId },
    orderBy: [{ status: "asc" }, { scheduledAt: "desc" }],
    include: {
      products: {
        orderBy: { sortOrder: "asc" },
        take: 50,
        include: { product: { select: productSummarySelect } }
      },
      auctions: {
        orderBy: { createdAt: "desc" },
        take: 80,
        include: {
          product: { select: productSummarySelect },
          highestBidder: { select: { id: true, nickname: true } },
          order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
          _count: { select: { bids: true } }
        }
      }
    }
  });
}

async function markHostConsoleOnline(hostId: string) {
  const now = new Date();
  const disconnectedLives = await prisma.liveSession.findMany({
    where: {
      hostId,
      status: { in: ["LIVE", "PAUSED"] },
      hostDisconnectedAt: { not: null }
    },
    select: { id: true }
  });

  const liveIds = disconnectedLives.map((live) => live.id);
  if (!liveIds.length) {
    await prisma.liveSession.updateMany({
      where: { hostId, status: "LIVE" },
      data: { hostLastSeenAt: now }
    });
    return;
  }

  await prisma.liveSession.updateMany({
    where: { id: { in: liveIds } },
    data: {
      status: "LIVE",
      hostLastSeenAt: now,
      hostDisconnectedAt: null,
      pausedAt: null,
      networkStatus: "良好"
    }
  });

  const updatedLives = await prisma.liveSession.findMany({
    where: { id: { in: liveIds } },
    include: {
      products: {
        orderBy: { sortOrder: "asc" },
        take: 50,
        include: { product: { select: productSummarySelect } }
      },
      auctions: {
        orderBy: { createdAt: "desc" },
        take: 80,
        include: {
          product: { select: productSummarySelect },
          highestBidder: { select: { id: true, nickname: true } },
          order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
          _count: { select: { bids: true } }
        }
      }
    }
  });

  for (const live of updatedLives) {
    io?.to(liveSessionRoom(live.id)).emit("live_session_state", { live });
    io?.to(hostLiveRoom(live.hostId)).emit("live_session_state", { live });
  }
  await emitLiveAuctions();
}

async function markHostConsoleOffline(hostId: string) {
  const now = new Date();
  const updatedLives = await prisma.liveSession.findMany({
    where: { hostId, status: { in: ["LIVE", "PAUSED"] }, hostDisconnectedAt: null },
    select: { id: true }
  });

  if (!updatedLives.length) return;

  await prisma.liveSession.updateMany({
    where: { id: { in: updatedLives.map((live) => live.id) } },
    data: {
      hostDisconnectedAt: now,
      hostLastSeenAt: now,
      networkStatus: "一般",
      streamStatus: "未推流"
    }
  });

  const lives = await prisma.liveSession.findMany({
    where: { id: { in: updatedLives.map((live) => live.id) } },
    include: {
      products: {
        orderBy: { sortOrder: "asc" },
        take: 50,
        include: { product: { select: productSummarySelect } }
      },
      auctions: {
        orderBy: { createdAt: "desc" },
        take: 80,
        include: {
          product: { select: productSummarySelect },
          highestBidder: { select: { id: true, nickname: true } },
          order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
          _count: { select: { bids: true } }
        }
      }
    }
  });

  for (const live of lives) {
    io?.to(liveSessionRoom(live.id)).emit("live_session_state", { live });
    io?.to(hostLiveRoom(live.hostId)).emit("live_session_state", { live });
  }
  await emitLiveAuctions();
}

async function getLiveSessionDetail(liveSessionId: string) {
  return prisma.liveSession.findUnique({
    where: { id: liveSessionId },
    include: {
      products: {
        orderBy: { sortOrder: "asc" },
        take: 50,
        include: { product: { select: productSummarySelect } }
      },
      auctions: {
        orderBy: { createdAt: "desc" },
        take: 80,
        include: {
          product: { select: productSummarySelect },
          highestBidder: { select: { id: true, nickname: true } },
          order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
          _count: { select: { bids: true } }
        }
      }
    }
  });
}

async function getRecentLiveComments(liveSessionId: string) {
  const comments = await prisma.liveComment.findMany({
    where: { liveSessionId },
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { user: { select: { id: true, nickname: true, role: true } } }
  });

  return comments.reverse().map((comment) => ({
    id: comment.id,
    liveSessionId: comment.liveSessionId,
    userId: comment.userId,
    nickname: comment.user.nickname,
    role: comment.user.role,
    content: comment.content,
    createdAt: comment.createdAt.toISOString()
  }));
}

// 查询单场竞拍详情，用于直播间状态同步。
async function getAuctionDetail(auctionId: string) {
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    include: {
      product: { select: productSummarySelect },
      host: { select: { id: true, nickname: true } },
      highestBidder: { select: { id: true, nickname: true } },
      order: true,
      bids: {
        orderBy: { createdAt: "desc" },
        take: 20,
        include: { user: { select: { id: true, nickname: true } } }
      },
      _count: { select: { bids: true } }
    }
  });

  return toPublicAuctionDto(auction);
}

// 查询主播当前正在管理的竞拍，用于让主播控制台加入实时房间。
async function getHostAuctions(hostId: string) {
  return prisma.auction.findMany({
    where: { hostId, status: "RUNNING" },
    select: { id: true }
  });
}

// 为单场竞拍加 Redis 锁，避免并发出价导致状态错乱。
export async function acquireAuctionLock(auctionId: string, timeoutMs = 5_000) {
  const redis = await getRedis();
  if (!redis) return { redis: null, lockId: null };

  const startedAt = Date.now();
  const lockKey = `lock:auction:${auctionId}`;

  while (Date.now() - startedAt <= timeoutMs) {
    const lockId = randomUUID();
    const result = await redis.set(lockKey, lockId, "PX", 3000, "NX");
    if (result === "OK") return { redis, lockId };
    await delay(20 + Math.floor(Math.random() * 20));
  }

  throw new RateLimitError("当前出价人数较多，请稍后重试");
}

// 释放当前请求持有的 Redis 出价锁。
export async function releaseAuctionLock(auctionId: string, lockId: string | null) {
  if (!lockId) return;

  const redis = await getRedis();
  if (!redis) return;

  await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1,
    `lock:auction:${auctionId}`,
    lockId
  );
}

// 记录直播间在线 socket，并返回当前在线人数。
async function addViewer(auctionId: string, socketId: string) {
  const redis = await getRedis();
  const member = viewerMember(socketId);

  if (redis) {
    await redis.sadd(`auction:${auctionId}:viewers`, member);
    await redis.expire(`auction:${auctionId}:viewers`, 60 * 60 * 12);
    return redis.scard(`auction:${auctionId}:viewers`);
  }

  const set = viewerFallback.get(auctionId) ?? new Set<string>();
  set.add(member);
  viewerFallback.set(auctionId, set);
  return getViewerCount(auctionId);
}

// 查询直播间当前普通用户在线人数，不改变在线人数集合。
async function getViewerCount(auctionId: string) {
  const redis = await getRedis();

  if (redis) {
    return redis.scard(`auction:${auctionId}:viewers`);
  }

  const set = viewerFallback.get(auctionId);
  if (!set) return 0;
  return Array.from(set).filter(isCustomerViewer).length;
}

// 移除直播间在线 socket，并返回当前在线人数。
async function removeViewer(auctionId: string, socketId: string) {
  const redis = await getRedis();
  const member = viewerMember(socketId);

  if (redis) {
    await redis.srem(`auction:${auctionId}:viewers`, member, socketId);
    return redis.scard(`auction:${auctionId}:viewers`);
  }

  const set = viewerFallback.get(auctionId);
  if (!set) return 0;
  set.delete(member);
  set.delete(socketId);
  return getViewerCount(auctionId);
}

async function addLiveViewer(liveSessionId: string, socketId: string) {
  const redis = await getRedis();
  const member = viewerMember(socketId);

  if (redis) {
    await redis.sadd(`live:${liveSessionId}:viewers`, member);
    await redis.expire(`live:${liveSessionId}:viewers`, 60 * 60 * 12);
    return redis.scard(`live:${liveSessionId}:viewers`);
  }

  const set = liveViewerFallback.get(liveSessionId) ?? new Set<string>();
  set.add(member);
  liveViewerFallback.set(liveSessionId, set);
  return getLiveViewerCount(liveSessionId);
}

async function cacheLiveHost(liveSessionId: string, hostId: string) {
  liveHostFallback.set(liveSessionId, hostId);
  const redis = await getRedis();
  if (!redis) return;
  await redis.set(`live:${liveSessionId}:host`, hostId, "EX", 60 * 60 * 12);
}

async function getCachedLiveHost(liveSessionId: string) {
  const redis = await getRedis();
  if (redis) {
    const hostId = await redis.get(`live:${liveSessionId}:host`);
    if (hostId) return hostId;
  }
  const fallbackHostId = liveHostFallback.get(liveSessionId);
  if (fallbackHostId) return fallbackHostId;
  const live = await prisma.liveSession.findUnique({ where: { id: liveSessionId }, select: { hostId: true } });
  if (live) await cacheLiveHost(liveSessionId, live.hostId);
  return live?.hostId ?? null;
}

async function getLiveViewerCount(liveSessionId: string) {
  const redis = await getRedis();

  if (redis) {
    return redis.scard(`live:${liveSessionId}:viewers`);
  }

  const set = liveViewerFallback.get(liveSessionId);
  if (!set) return 0;
  return Array.from(set).filter(isCustomerViewer).length;
}

async function removeLiveViewer(liveSessionId: string, socketId: string) {
  const redis = await getRedis();
  const member = viewerMember(socketId);

  if (redis) {
    await redis.srem(`live:${liveSessionId}:viewers`, member, socketId);
    return redis.scard(`live:${liveSessionId}:viewers`);
  }

  const set = liveViewerFallback.get(liveSessionId);
  if (!set) return 0;
  set.delete(member);
  set.delete(socketId);
  return getLiveViewerCount(liveSessionId);
}

async function clearLiveViewers(liveSessionId: string) {
  const redis = await getRedis();
  if (redis) {
    await redis.del(`live:${liveSessionId}:viewers`);
  }
  liveViewerFallback.delete(liveSessionId);
  liveHostFallback.delete(liveSessionId);
}

async function syncLiveViewerCount(liveSessionId: string, viewerCount: number) {
  await prisma.liveSession.update({
    where: { id: liveSessionId },
    data: { onlineCount: viewerCount }
  }).catch(() => undefined);
}

function metricSampleTime(date = new Date()) {
  const bucketMs = 60 * 1000;
  return new Date(Math.floor(date.getTime() / bucketMs) * bucketMs);
}

export async function recordLiveMetricSnapshot(liveSessionId: string, values: { onlineCount?: number; bidderCount?: number }) {
  const current = await prisma.liveSession.findUnique({
    where: { id: liveSessionId },
    select: { status: true, onlineCount: true, auctions: { select: { id: true } } }
  });

  if (!current) return;
  if (current.status !== "LIVE" && current.status !== "PAUSED") return;

  const bidderCount = values.bidderCount ?? (current.auctions.length
    ? await prisma.bid.groupBy({
      by: ["userId"],
      where: { auctionId: { in: current.auctions.map((auction) => auction.id) } }
    }).then((rows) => rows.length)
    : 0) ?? 0;

  const sampledAt = metricSampleTime();
  const onlineCount = values.onlineCount ?? current.onlineCount;
  const existing = await prisma.liveMetricSnapshot.findUnique({
    where: { liveSessionId_sampledAt: { liveSessionId, sampledAt } },
    select: { onlineCount: true, bidderCount: true }
  }).catch(() => null);

  if (existing) {
    await prisma.liveMetricSnapshot.update({
      where: { liveSessionId_sampledAt: { liveSessionId, sampledAt } },
      data: {
        onlineCount: Math.max(existing.onlineCount, onlineCount),
        bidderCount: Math.max(existing.bidderCount, bidderCount)
      }
    }).catch(() => undefined);
    return;
  }

  await prisma.liveMetricSnapshot.create({
    data: {
      liveSessionId,
      sampledAt,
      onlineCount,
      bidderCount
    }
  }).catch(() => undefined);
}

async function getAuctionBidderCount(auctionId: string) {
  const redis = await getRedis();
  if (redis) {
    const count = await redis.zcard(`auction:${auctionId}:ranking`).catch(() => 0);
    if (count > 0) return count;
  }

  return prisma.bid.groupBy({
    by: ["userId"],
    where: { auctionId }
  }).then((rows) => rows.length);
}

async function broadcastLiveViewerCount(liveSessionId: string, viewerCount: number) {
  await syncLiveViewerCount(liveSessionId, viewerCount);
  await recordLiveMetricSnapshot(liveSessionId, { onlineCount: viewerCount });
  io?.to(liveSessionRoom(liveSessionId)).emit("viewer_count_update", { liveSessionId, viewerCount });
  io?.to("lobby").emit("viewer_count_update", { liveSessionId, viewerCount });
  const hostId = await getCachedLiveHost(liveSessionId);
  if (hostId) {
    io?.to(hostLiveRoom(hostId)).emit("viewer_count_update", { liveSessionId, viewerCount });
  }
}

// 缓存竞拍关键实时状态，供高频读取场景使用。
async function cacheAuctionState(auction: any) {
  if (!auction) return;

  const redis = await getRedis();
  if (!redis) return;

  const key = `auction:${auction.id}`;
  await redis.set(
    `${key}:state`,
    JSON.stringify({
      auctionId: auction.id,
      status: auction.status,
      currentPrice: auction.currentPrice,
      highestBidderId: auction.highestBidderId,
      endTime: auction.endTime,
      minIncrement: auction.minIncrement,
      capPrice: auction.capPrice,
      autoExtendSec: auction.autoExtendSec,
      autoExtendCount: auction.autoExtendCount,
      maxAutoExtendCount: auction.maxAutoExtendCount,
      maxDurationSec: auction.maxDurationSec
    }),
    "EX",
    60 * 60 * 24
  );
}

// 缓存最近出价、排行榜和用户昵称。
async function cacheBid(auctionId: string, userId: string, nickname: string, amount: number, bid: unknown) {
  const redis = await getRedis();
  if (!redis) return;

  const key = `auction:${auctionId}`;
  await redis.zadd(`${key}:ranking`, amount, userId);
  await redis.hset(`${key}:bidder_names`, userId, nickname);
  await redis.lpush(`${key}:recent_bids`, JSON.stringify(bid));
  await redis.ltrim(`${key}:recent_bids`, 0, 19);
  await redis.expire(`${key}:ranking`, 60 * 60 * 24);
  await redis.expire(`${key}:bidder_names`, 60 * 60 * 24);
  await redis.expire(`${key}:recent_bids`, 60 * 60 * 24);
}

// 清理一场竞拍结束后的 Redis 实时缓存。
async function clearAuctionCache(auctionId: string) {
  const redis = await getRedis();
  if (!redis) return;

  await redis.del(
    `auction:${auctionId}:state`,
    `auction:${auctionId}:ranking`,
    `auction:${auctionId}:bidder_names`,
    `auction:${auctionId}:recent_bids`,
    `auction:${auctionId}:viewers`,
    `lock:auction:${auctionId}`
  );
}

function headerString(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function isTrustedProxyAddress(address: string) {
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "::1"
    || normalized === "127.0.0.1"
    || normalized.startsWith("10.")
    || normalized.startsWith("192.168.")
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized)
    || normalized.startsWith("fe80:")
    || normalized.startsWith("fc")
    || normalized.startsWith("fd");
}

function socketClientIp(socket: { handshake: { address: string; headers: Record<string, string | string[] | undefined> } }) {
  const remoteAddress = socket.handshake.address || "unknown";
  if (!isTrustedProxyAddress(remoteAddress)) return remoteAddress;

  const forwarded = headerString(socket.handshake.headers["x-forwarded-for"])?.split(",")[0]?.trim();
  const realIp = headerString(socket.handshake.headers["x-real-ip"])?.trim();
  return forwarded || realIp || remoteAddress;
}

function socketDeviceId(socket: { handshake: { auth: Record<string, unknown>; headers: Record<string, string | string[] | undefined> } }) {
  const authDeviceId = socket.handshake.auth.deviceId;
  if (typeof authDeviceId === "string" && authDeviceId.trim()) return authDeviceId.trim();
  const header = socket.handshake.headers["x-device-id"];
  const headerDeviceId = Array.isArray(header) ? header[0] : header;
  return headerDeviceId?.trim() || "unknown";
}

async function settleAndBroadcastExpiredAuction(error: AuctionExpiredError) {
  await settleExpiredAuction(error.auction);
  if (error.auction.liveSessionId) {
    try {
      await emitLiveSessionState(error.auction.liveSessionId);
    } catch (emitError) {
      logger.warn("emit_live_session_state_after_expire_failed", {
        auctionId: error.auction.id,
        liveSessionId: error.auction.liveSessionId,
        error: emitError
      });
    }
  }
  await emitAuctionEnded(error.auction.id);
}

// 处理 WebSocket 出价：校验、加锁、写库、更新缓存。
async function placeBid(auctionId: string, user: SafeUser, amount: number) {
  if (user.role !== "CUSTOMER") {
    throw new Error("只有普通用户可以出价");
  }

  if (!Number.isFinite(amount)) {
    throw new Error("出价金额无效");
  }

  const { lockId } = await acquireAuctionLock(auctionId);

  try {
    const result = await placeAuctionBid(auctionId, user.id, amount);
    if (!result.auction) throw new Error("竞拍状态异常");
    const auction = toRealtimeAuctionDto(result.auction);

    await cacheAuctionState(auction);
    await cacheBid(auctionId, user.id, user.nickname, result.bid.amount, result.bid);
    if (result.auction.liveSessionId) {
      const bidderCount = await getAuctionBidderCount(result.auction.id);
      await recordLiveMetricSnapshot(result.auction.liveSessionId, { bidderCount });
    }

    if (result.ended) {
      return { auction, ended: true };
    }

    return { auction, ended: false };
  } catch (error) {
    if (error instanceof AuctionExpiredError) {
      await settleAndBroadcastExpiredAuction(error);
    }
    throw error;
  } finally {
    await releaseAuctionLock(auctionId, lockId);
  }
}

function canJoinAuction(auction: any, user: SafeUser) {
  if (!auction) return false;
  if (user.role === "HOST") return auction.hostId === user.id;
  if (auction.status === "RUNNING") return true;
  return auction.highestBidderId === user.id || (auction.bids ?? []).some((bid: { userId: string }) => bid.userId === user.id);
}

// 获取已初始化的 Socket.IO 服务实例。
export function getRealtimeServer() {
  return io;
}

export function hasHostConsoleConnection(hostId: string) {
  return Boolean(hostDashboardSockets.get(hostId)?.size);
}

// 向直播大厅广播当前正在进行的竞拍列表。
export async function emitLiveAuctions() {
  if (!io) return;
  await clearMobileLiveHallCache();
  if (!getSocketRoomSize("lobby")) return;
  io.to("lobby").emit("live_auctions", { auctions: await getLiveAuctions() });
}

export async function emitLiveAuctionsSoon(delayMs = 500) {
  if (!io) return;
  if (liveAuctionsBroadcastTimer) return;
  liveAuctionsBroadcastTimer = setTimeout(() => {
    liveAuctionsBroadcastTimer = null;
    if (liveAuctionsBroadcastInFlight) return;
    liveAuctionsBroadcastInFlight = true;
    emitLiveAuctions()
      .catch((error) => logger.warn("emit_live_auctions_failed", { error }))
      .finally(() => {
        liveAuctionsBroadcastInFlight = false;
      });
  }, delayMs);
}

export async function emitLiveSessions(hostId: string) {
  if (!io) return;
  if (!getSocketRoomSize(hostLiveRoom(hostId))) return;
  io.to(hostLiveRoom(hostId)).emit("live_sessions", { lives: await getHostLiveSessions(hostId) });
}

export async function emitLiveSessionState(liveSessionId: string) {
  if (!io) return;
  await clearMobileLiveHallCache();
  if (!getSocketRoomSize(liveSessionRoom(liveSessionId))) {
    const hostId = await getCachedLiveHost(liveSessionId);
    if (!hostId || !getSocketRoomSize(hostLiveRoom(hostId))) return;
  }
  const live = await getLiveSessionDetail(liveSessionId);
  if (!live) return;
  io.to(liveSessionRoom(liveSessionId)).emit("live_session_state", { live });
  io.to(hostLiveRoom(live.hostId)).emit("live_session_state", { live });
}

export async function emitLiveEnded(liveSessionId: string) {
  if (!io) return;
  await clearMobileLiveHallCache();
  const live = await getLiveSessionDetail(liveSessionId);
  await clearLiveViewers(liveSessionId);
  await broadcastLiveViewerCount(liveSessionId, 0);
  io.to(liveSessionRoom(liveSessionId)).emit("live_ended", { liveSessionId, live });
  if (live) {
    io.to(hostLiveRoom(live.hostId)).emit("live_ended", { liveSessionId, live });
  }
}

// 向指定竞拍房间广播最新竞拍状态。
export async function emitAuctionState(auctionId: string, event = "auction_state") {
  if (!io) return;
  if (!getSocketRoomSize(roomName(auctionId))) return;

  const auction = await getAuctionDetail(auctionId);
  if (!auction) return;

  io.to(roomName(auctionId)).emit(event, { auction: toRealtimeAuctionDto(auction) });
}

// 广播竞拍结束事件，并同步清理实时缓存。
export async function emitAuctionEnded(auctionId: string) {
  await clearMobileLiveHallCache();
  await emitAuctionState(auctionId, "auction_ended");
  await clearAuctionCache(auctionId);
  await emitLiveAuctionsSoon();
}

// 初始化 Socket.IO 实时网关并注册所有实时事件。
export async function initializeRealtime(server: HttpServer) {
  io = new Server(server, {
    cors: {
      origin: [env.merchantOrigin, env.mobileOrigin],
      credentials: true
    }
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    const payload = typeof token === "string" ? verifyToken(token) : null;

    if (!payload) {
      logger.warn("socket_auth_failed", {
        socketId: socket.id,
        ip: socketClientIp(socket),
        reason: "invalid_token"
      });
      next(new Error("登录已失效"));
      return;
    }

    const cachedUser = readAuthCache(payload.userId);
    const user = cachedUser?.tokenVersion === payload.tokenVersion ? cachedUser : await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { id: true, nickname: true, email: true, role: true, tokenVersion: true }
    });

    if (!user) {
      logger.warn("socket_auth_failed", {
        socketId: socket.id,
        ip: socketClientIp(socket),
        userId: payload.userId,
        reason: "user_not_found"
      });
      next(new Error("用户不存在"));
      return;
    }

    if (user.tokenVersion !== payload.tokenVersion) {
      logger.warn("socket_auth_failed", {
        socketId: socket.id,
        ip: socketClientIp(socket),
        userId: payload.userId,
        reason: "token_version_mismatch"
      });
      next(new Error("登录已失效"));
      return;
    }

    writeAuthCache(payload.userId, user);
    socket.data.user = user;
    socket.data.clientIp = socketClientIp(socket);
    socket.data.deviceId = socketDeviceId(socket);
    socket.data.auctions = new Set<string>();
    socket.data.viewerAuctions = new Set<string>();
    socket.data.liveSessions = new Set<string>();
    socket.data.viewerLiveSessions = new Set<string>();
    socket.data.hostDashboardJoined = false;
    next();
  });

  io.on("connection", (socket) => {
    const data = socket.data as SocketData;
    logger.info("socket_connected", {
      socketId: socket.id,
      userId: data.user.id,
      role: data.user.role,
      ip: data.clientIp,
      deviceId: data.deviceId
    });

    socket.on("join_lobby", async (_payload, callback) => {
      try {
        socket.join("lobby");
        const auctions = await getLiveAuctions();
        socket.emit("live_auctions", { auctions });
        callback?.({ ok: true });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "加入大厅失败" });
      }
    });

    socket.on("leave_lobby", () => {
      socket.leave("lobby");
    });

    socket.on("join_host_dashboard", async (_payload, callback) => {
      try {
        if (data.user.role !== "HOST") throw new Error("只有主播可以进入控制台实时频道");

        const sockets = hostDashboardSockets.get(data.user.id) ?? new Set<string>();
        sockets.add(socket.id);
        hostDashboardSockets.set(data.user.id, sockets);
        data.hostDashboardJoined = true;
        await markHostConsoleOnline(data.user.id);
        socket.join(hostLiveRoom(data.user.id));
        socket.emit("live_sessions", { lives: await getHostLiveSessions(data.user.id) });

        const auctions = await getHostAuctions(data.user.id);

        for (const auction of auctions) {
          socket.join(roomName(auction.id));
          data.auctions.add(auction.id);

          const viewerCount = await getViewerCount(auction.id);
          socket.emit("viewer_count_update", { auctionId: auction.id, viewerCount });
        }

        callback?.({ ok: true });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "加入主播实时频道失败" });
      }
    });

    socket.on("join_live_session", async (payload: { liveSessionId?: string }, callback) => {
      try {
        const liveSessionId = String(payload?.liveSessionId ?? "");
        if (!liveSessionId) throw new Error("缺少直播场次 ID");

        const live = await getLiveSessionDetail(liveSessionId);
        if (!live) throw new Error("直播场次不存在");
        if (data.user.role === "HOST" && live.hostId !== data.user.id) throw new Error("无权进入该直播控制台");
        await cacheLiveHost(liveSessionId, live.hostId);
        if (data.user.role === "HOST") {
          const sockets = hostDashboardSockets.get(data.user.id) ?? new Set<string>();
          sockets.add(socket.id);
          hostDashboardSockets.set(data.user.id, sockets);
          data.hostDashboardJoined = true;
          await markHostConsoleOnline(data.user.id);
        }

        socket.join(liveSessionRoom(liveSessionId));
        data.liveSessions.add(liveSessionId);
        const shouldCountViewer = data.user.role === "CUSTOMER" && (live.status === "LIVE" || live.status === "PAUSED") && !data.viewerLiveSessions.has(liveSessionId);
        const viewerCount = shouldCountViewer ? await addLiveViewer(liveSessionId, socket.id) : await getLiveViewerCount(liveSessionId);
        if (shouldCountViewer) data.viewerLiveSessions.add(liveSessionId);
        socket.emit("live_session_state", { live });
        if (live.status === "ENDED") socket.emit("live_ended", { liveSessionId, live });
        socket.emit("chat_history", { liveSessionId, messages: await getRecentLiveComments(liveSessionId) });
        await broadcastLiveViewerCount(liveSessionId, viewerCount);
        callback?.({ ok: true });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "进入直播场次失败" });
      }
    });

    socket.on("leave_live_session", (payload: { liveSessionId?: string }) => {
      const liveSessionId = String(payload?.liveSessionId ?? "");
      if (!liveSessionId) return;
      socket.leave(liveSessionRoom(liveSessionId));
      data.liveSessions.delete(liveSessionId);
      if (!data.viewerLiveSessions.has(liveSessionId)) return;
      removeLiveViewer(liveSessionId, socket.id).then((viewerCount) => {
        data.viewerLiveSessions.delete(liveSessionId);
        return broadcastLiveViewerCount(liveSessionId, viewerCount);
      }).catch(() => undefined);
    });

    socket.on("join_auction", async (payload: { auctionId?: string }, callback) => {
      try {
        const auctionId = String(payload?.auctionId ?? "");
        if (!auctionId) throw new Error("缺少竞拍 ID");

        const auction = await getAuctionDetail(auctionId);
        if (!canJoinAuction(auction, data.user)) throw new Error("竞拍不存在或无权限");

        socket.join(roomName(auctionId));
        data.auctions.add(auctionId);

        const viewerCount = data.user.role === "CUSTOMER" ? await addViewer(auctionId, socket.id) : await getViewerCount(auctionId);
        if (data.user.role === "CUSTOMER") data.viewerAuctions.add(auctionId);

        socket.emit("auction_state", { auction: toRealtimeAuctionDto(auction) });
        if (data.user.role === "CUSTOMER") {
          io?.to(roomName(auctionId)).emit("viewer_count_update", { auctionId, viewerCount });
        } else {
          socket.emit("viewer_count_update", { auctionId, viewerCount });
        }
        callback?.({ ok: true });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "进入直播间失败" });
      }
    });

    socket.on("leave_auction", async (payload: { auctionId?: string }) => {
      const auctionId = String(payload?.auctionId ?? "");
      if (!auctionId) return;

      socket.leave(roomName(auctionId));
      data.auctions.delete(auctionId);
      if (!data.viewerAuctions.has(auctionId)) return;

      const viewerCount = await removeViewer(auctionId, socket.id);
      data.viewerAuctions.delete(auctionId);
      io?.to(roomName(auctionId)).emit("viewer_count_update", { auctionId, viewerCount });
    });

      socket.on("place_bid", async (payload: { auctionId?: string; amount?: number }, callback) => {
      try {
        const auctionId = String(payload?.auctionId ?? "");
        const amount = Number(payload?.amount);
        assertRateLimit(`bid:user:${data.user.id}`, 1, 1_500, "出价太频繁，请稍后再试");
        assertRateLimit(`bid:socket:${socket.id}`, 8, 10_000, "出价太频繁，请稍后再试");
        assertRateLimit(`bid:ip:${data.clientIp}`, 200, 1_000, "出价太频繁，请稍后再试");
        assertRateLimit(`bid:device:${data.deviceId}`, 20, 1_000, "出价太频繁，请稍后再试");
        assertRateLimit(`bid:auction:${auctionId}`, 200, 1_000, "当前出价人数较多，请稍后重试");
        const result = await placeBid(auctionId, data.user, amount);

        if (result.ended) {
          await emitAuctionEnded(auctionId);
          if (result.auction?.liveSessionId) {
            await emitLiveSessionState(result.auction.liveSessionId);
          }
        } else {
          io?.to(roomName(auctionId)).emit("bid_update", { auction: toRealtimeAuctionDto(result.auction) });
          await emitLiveAuctionsSoon();
        }
        callback?.({ ok: true, auction: result.auction });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "出价失败" });
      }
    });

    socket.on("send_chat", async (payload: { auctionId?: string; liveSessionId?: string; content?: string }, callback) => {
      try {
        const auctionId = String(payload?.auctionId ?? "");
        const payloadLiveSessionId = String(payload?.liveSessionId ?? "");
        const content = String(payload?.content ?? "").trim();
        assertRateLimit(`chat:${socket.id}`, 6, 10_000, "发送太频繁，请稍后再试");
        let liveSessionId = payloadLiveSessionId;

        if (!liveSessionId && auctionId) {
          const auction = await prisma.auction.findUnique({ where: { id: auctionId }, select: { liveSessionId: true } });
          liveSessionId = auction?.liveSessionId ?? "";
        }
        if (!liveSessionId) throw new Error("缺少直播间 ID");
        if (!content) throw new Error("请输入弹幕内容");
        if (content.length > 80) throw new Error("弹幕最多 80 个字");
        const live = await prisma.liveSession.findUnique({ where: { id: liveSessionId }, select: { status: true } });
        if (!live || live.status !== "LIVE") throw new Error("直播已结束，无法发送评论");

        const comment = await prisma.liveComment.create({
          data: { liveSessionId, userId: data.user.id, content },
          include: { user: { select: { id: true, nickname: true, role: true } } }
        });
        const message = {
          id: comment.id,
          liveSessionId,
          auctionId: auctionId || undefined,
          userId: comment.userId,
          nickname: comment.user.nickname,
          role: comment.user.role,
          content: comment.content,
          createdAt: comment.createdAt.toISOString()
        };

        io?.to(liveSessionRoom(liveSessionId)).emit("chat_message", { message });
        callback?.({ ok: true, message });
      } catch (error) {
        callback?.({ ok: false, message: error instanceof Error ? error.message : "弹幕发送失败" });
      }
    });

    socket.on("disconnect", async () => {
      try {
        for (const liveSessionId of data.viewerLiveSessions) {
          const viewerCount = await removeLiveViewer(liveSessionId, socket.id);
          await broadcastLiveViewerCount(liveSessionId, viewerCount);
        }
        for (const auctionId of data.viewerAuctions) {
          const viewerCount = await removeViewer(auctionId, socket.id);
          io?.to(roomName(auctionId)).emit("viewer_count_update", { auctionId, viewerCount });
        }
        if (data.user.role === "HOST" && data.hostDashboardJoined) {
          const sockets = hostDashboardSockets.get(data.user.id);
          sockets?.delete(socket.id);
          if (!sockets || sockets.size === 0) {
            hostDashboardSockets.delete(data.user.id);
            await markHostConsoleOffline(data.user.id);
          } else {
            hostDashboardSockets.set(data.user.id, sockets);
          }
        }
      } catch (error) {
        logger.warn("socket_disconnect_cleanup_failed", {
          socketId: socket.id,
          userId: data.user.id,
          role: data.user.role,
          error
        });
      } finally {
        eventRateLimits.delete(`bid:socket:${socket.id}`);
        eventRateLimits.delete(`chat:${socket.id}`);
        logger.info("socket_disconnected", {
          socketId: socket.id,
          userId: data.user.id,
          role: data.user.role
        });
      }
    });
  });

  logger.info("realtime_gateway_ready");
}

export { cacheAuctionState };
