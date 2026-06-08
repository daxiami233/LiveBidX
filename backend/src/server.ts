import { createServer } from "node:http";
import { join } from "node:path";
import cors from "cors";
import express from "express";
import { env } from "./config/env.js";
import { prisma } from "./config/prisma.js";
import { disconnectRedis } from "./config/redis.js";
import { requestLogger } from "./middleware/requestLogger.js";
import auctionRoutes from "./modules/auction/auction.routes.js";
import authRoutes from "./modules/auth/auth.routes.js";
import liveRoutes from "./modules/live/live.routes.js";
import merchantRoutes from "./modules/merchant/merchant.routes.js";
import mobileRoutes from "./modules/mobile/mobile.routes.js";
import { clearMobileLiveHallCache } from "./modules/mobile/liveHallCache.js";
import orderRoutes from "./modules/order/order.routes.js";
import productRoutes from "./modules/product/product.routes.js";
import supportRoutes from "./modules/support/support.routes.js";
import uploadRoutes from "./modules/upload/upload.routes.js";
import { closeAuction, settleExpiredAuction } from "./modules/auction/auction.service.js";
import { emitAuctionEnded, emitLiveEnded, emitLiveSessionState, hasHostConsoleConnection, initializeRealtime } from "./realtime/auctionGateway.js";
import { closeLogger, logger } from "./utils/logger.js";

export const app = express();
app.set("trust proxy", "loopback, linklocal, uniquelocal");
const allowedOrigins = new Set([
  env.merchantOrigin,
  env.mobileOrigin,
]);

if (env.nodeEnv !== "production") {
  allowedOrigins.add("http://localhost:5173");
  allowedOrigins.add("http://127.0.0.1:5173");
  allowedOrigins.add("http://localhost:5174");
  allowedOrigins.add("http://127.0.0.1:5174");
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("当前前端地址未被后端 CORS 允许"));
    },
    credentials: true
  })
);
app.use(requestLogger);
app.use(express.json({ limit: "1mb" }));
app.use("/uploads", express.static(join(process.cwd(), "backend", "uploads"), { maxAge: "7d", immutable: true }));

app.get("/api/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", service: "LiveBidX API", database: "ok" });
  } catch (error) {
    logger.error("database_health_check_failed", { requestId: res.locals.requestId, error });
    res.status(503).json({ status: "error", service: "LiveBidX API", database: "unavailable" });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/products", productRoutes);
app.use("/api/lives", liveRoutes);
app.use("/api/merchant", merchantRoutes);
app.use("/api/auctions", auctionRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/mobile", mobileRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/uploads", uploadRoutes);

app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error("request_error", {
    requestId: res.locals.requestId,
    method: req.method,
    path: req.originalUrl,
    userId: res.locals.user?.id,
    role: res.locals.user?.role,
    error
  });

  if (error instanceof Error && (error.name.startsWith("Prisma") || error.message.includes("prisma.") || error.message.includes("The table"))) {
    res.status(500).json({ message: "数据库结构未初始化或与当前服务不匹配，请执行 Prisma 迁移后重试" });
    return;
  }

  if (error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number") {
    res.status(error.statusCode).json({ message: error instanceof Error ? error.message : "请求过于频繁" });
    return;
  }

  res.status(500).json({ message: "服务器内部错误" });
});

export const server = createServer(app);

let closingExpiredAuctions = false;
let expiredAuctionTimer: NodeJS.Timeout | null = null;
let liveStateSweepTimer: NodeJS.Timeout | null = null;

export async function runExpiredAuctionSweep() {
  if (closingExpiredAuctions) return;
  closingExpiredAuctions = true;
  try {
    const expired = await prisma.auction.findMany({
      where: { status: "RUNNING", endTime: { lte: new Date() } },
      select: { id: true, liveSessionId: true, productId: true }
    });

    for (const auction of expired) {
      await settleExpiredAuction(auction);
      if (auction.liveSessionId) await emitLiveSessionState(auction.liveSessionId);
      await emitAuctionEnded(auction.id);
    }
  } catch (error) {
    logger.error("expired_auction_sweep_failed", { error });
  } finally {
    closingExpiredAuctions = false;
  }
}

export async function runLiveStateSweep() {
  try {
    const now = new Date();
    const pendingCancelWindowMs = 10 * 60 * 1000;
    const graceMs = 2 * 60 * 1000;
    const pauseAfterMs = 5 * 60 * 1000;
    const endAfterMs = 30 * 60 * 1000;

    const lives = await prisma.liveSession.findMany({
      where: { status: { in: ["SCHEDULED", "LIVE", "PAUSED"] } },
      include: {
        auctions: {
          where: { status: "RUNNING" },
          select: { id: true, endTime: true }
        }
      }
    });

    for (const live of lives) {
      if (live.status === "SCHEDULED") {
        const scheduledAt = live.scheduledAt.getTime();
        if (now.getTime() - scheduledAt >= pendingCancelWindowMs) {
          await prisma.liveSession.update({
            where: { id: live.id },
            data: {
              status: "CANCELLED",
              endedAt: now,
              streamStatus: "未推流",
              networkStatus: "一般"
            }
          });
          logger.warn("live_session_auto_cancelled", { liveSessionId: live.id, hostId: live.hostId });
          await clearMobileLiveHallCache();
          await emitLiveSessionState(live.id);
        }
        continue;
      }

      const hasCurrentAuction = live.auctions.length > 0 || Boolean(live.activeAuctionProductId);
      if (!live.hostDisconnectedAt && hasHostConsoleConnection(live.hostId)) continue;

      const inferredDisconnectedAt = live.hostDisconnectedAt
        ?? live.hostLastSeenAt
        ?? live.startedAt
        ?? live.createdAt;
      const disconnectedFor = now.getTime() - inferredDisconnectedAt.getTime();

      if (disconnectedFor >= endAfterMs) {
        if (live.status !== "ENDED") {
          const endedAt = new Date();
          for (const auction of live.auctions) {
            await closeAuction(auction.id, endedAt);
            await emitAuctionEnded(auction.id);
          }
          await prisma.liveSession.update({
            where: { id: live.id },
            data: {
              status: "ENDED",
              endedAt,
              activeAuctionProductId: null,
              currentProductId: null,
              hostDisconnectedAt: live.hostDisconnectedAt ?? inferredDisconnectedAt,
              streamStatus: "未推流"
            }
          });
          logger.warn("live_session_auto_ended", { liveSessionId: live.id, hostId: live.hostId, disconnectedForMs: disconnectedFor });
          await emitLiveSessionState(live.id);
          await emitLiveEnded(live.id);
        }
        continue;
      }

      if (disconnectedFor >= pauseAfterMs && live.status !== "PAUSED") {
        await prisma.liveSession.update({
          where: { id: live.id },
          data: {
            status: "PAUSED",
            pausedAt: live.pausedAt ?? now,
            hostDisconnectedAt: live.hostDisconnectedAt ?? inferredDisconnectedAt,
            streamStatus: "未推流",
            networkStatus: "一般"
          }
        });
        logger.warn("live_session_auto_paused", { liveSessionId: live.id, hostId: live.hostId, disconnectedForMs: disconnectedFor });
        await emitLiveSessionState(live.id);
        continue;
      }

      if (!hasCurrentAuction && disconnectedFor >= graceMs && live.status === "LIVE") {
        await prisma.liveSession.update({
          where: { id: live.id },
          data: {
            status: "PAUSED",
            pausedAt: live.pausedAt ?? now,
            hostDisconnectedAt: live.hostDisconnectedAt ?? inferredDisconnectedAt,
            streamStatus: "未推流",
            networkStatus: "一般"
          }
        });
        logger.warn("live_session_auto_paused", { liveSessionId: live.id, hostId: live.hostId, disconnectedForMs: disconnectedFor });
        await emitLiveSessionState(live.id);
      }
    }
  } catch (error) {
    logger.error("live_state_sweep_failed", { error });
  }
}

export function startExpiredAuctionScheduler(intervalMs = 10_000) {
  if (expiredAuctionTimer) return expiredAuctionTimer;
  expiredAuctionTimer = setInterval(runExpiredAuctionSweep, intervalMs);
  return expiredAuctionTimer;
}

export function startLiveStateScheduler(intervalMs = 15_000) {
  if (liveStateSweepTimer) return liveStateSweepTimer;
  liveStateSweepTimer = setInterval(runLiveStateSweep, intervalMs);
  return liveStateSweepTimer;
}

if (process.env.NODE_ENV !== "test") {
  await initializeRealtime(server);
  startExpiredAuctionScheduler();
  startLiveStateScheduler();
  server.listen(env.port, () => {
    logger.info("server_started", { port: env.port, logDir: env.logDir });
  });
}

// 优雅关闭数据库、Redis 和 HTTP 服务。
export async function shutdown() {
  if (expiredAuctionTimer) {
    clearInterval(expiredAuctionTimer);
    expiredAuctionTimer = null;
  }
  if (liveStateSweepTimer) {
    clearInterval(liveStateSweepTimer);
    liveStateSweepTimer = null;
  }
  await prisma.$disconnect();
  await disconnectRedis();
  logger.info("server_shutdown");
  server.close(() => {
    closeLogger();
    process.exit(0);
  });
}

if (process.env.NODE_ENV !== "test") {
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
