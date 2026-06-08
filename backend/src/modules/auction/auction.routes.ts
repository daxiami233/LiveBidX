import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { prisma } from "../../config/prisma.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import {
  acquireAuctionLock,
  cacheAuctionState,
  emitAuctionEnded,
  emitAuctionState,
  emitLiveAuctions,
  emitLiveAuctionsSoon,
  emitLiveSessionState,
  releaseAuctionLock,
  assertRateLimit
} from "../../realtime/auctionGateway.js";
import { advanceLiveAfterAuction, AuctionExpiredError, closeAuction, placeAuctionBid, settleExpiredAuction } from "./auction.service.js";
import { DB_INT_MAX, isPositiveDbInt } from "../../utils/http.js";
import { productSummarySelect } from "../product/product.select.js";
import { logger } from "../../utils/logger.js";

const router = Router();
const MAX_AUTO_EXTEND_COUNT = 10;
const auctionDetailInclude = {
  product: { select: productSummarySelect },
  liveSession: true,
  host: { select: { id: true, nickname: true } },
  highestBidder: { select: { id: true, nickname: true } },
  order: true,
  bids: {
    orderBy: { createdAt: "desc" as const },
    take: 20,
    include: { user: { select: { id: true, nickname: true } } }
  },
  _count: { select: { bids: true } }
};

// 包装异步路由，把异常交给 Express 统一错误处理中间件。
function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

// 把 Prisma 查询结果整理成前端需要的竞拍 DTO。
function toAuctionDto(auction: any) {
  return {
    ...auction,
    bidCount: auction._count?.bids ?? auction.bids?.length ?? 0,
    bids: auction.bids ?? undefined,
    _count: undefined
  };
}

function toAuctionDtoForUser(auction: any, user: { id: string; role: string }) {
  if (!auction) return auction;
  const canSeeOrder = user.role === "HOST" && auction.hostId === user.id
    || auction.order?.buyerId === user.id;

  return toAuctionDto({
    ...auction,
    order: canSeeOrder ? auction.order : undefined
  });
}

function isAuctionVisibleToUser(auction: { status: string; hostId: string; highestBidderId?: string | null; bids?: Array<{ userId: string }> }, user: { id: string; role: string }) {
  if (user.role === "HOST") return auction.hostId === user.id;
  if (auction.status === "RUNNING") return true;
  return auction.highestBidderId === user.id || (auction.bids ?? []).some((bid) => bid.userId === user.id);
}

function getClientIp(req: Request) {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function getDeviceId(req: Request): string {
  const header = req.headers["x-device-id"];
  return Array.isArray(header) ? header[0] ?? "unknown" : header || "unknown";
}

function runAfterResponse(task: () => Promise<void>, label: string) {
  void task().catch((error) => logger.error(label, { error }));
}

async function emitAuctionSettlement(auction: { id: string; liveSessionId: string | null; productId: string }) {
  if (auction.liveSessionId) {
    await emitLiveSessionState(auction.liveSessionId);
  }
  await emitAuctionEnded(auction.id);
}

// 获取直播大厅中正在进行的竞拍。
router.get(
  "/live",
  requireAuth,
  asyncHandler(async (_req, res) => {
    const auctions = await prisma.auction.findMany({
      where: { status: "RUNNING" },
      orderBy: { createdAt: "desc" },
      include: {
        product: { select: productSummarySelect },
        liveSession: true,
        host: { select: { id: true, nickname: true } },
        highestBidder: { select: { id: true, nickname: true } },
        _count: { select: { bids: true } }
      }
    });

    res.json({ auctions: auctions.map(toAuctionDto) });
  })
);

// 获取当前主播创建过的竞拍。
router.get(
  "/host",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (_req, res) => {
    const page = Math.max(1, Number(_req.query.page ?? 1));
    const pageSize = Math.max(1, Math.min(100, Number(_req.query.pageSize ?? 50)));
    const [total, auctions] = await Promise.all([
      prisma.auction.count({ where: { hostId: res.locals.user.id } }),
      prisma.auction.findMany({
      where: { hostId: res.locals.user.id },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        product: { select: productSummarySelect },
        liveSession: true,
        highestBidder: { select: { id: true, nickname: true } },
        bids: {
          orderBy: { createdAt: "desc" },
          take: 20,
          include: { user: { select: { id: true, nickname: true } } }
        },
        order: true,
        _count: { select: { bids: true } }
      }
    })
    ]);

    res.json({ auctions: auctions.map(toAuctionDto), pagination: { page, pageSize, total } });
  })
);

// 获取单场竞拍详情，并在超时时自动落锤。
router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const auction = await prisma.auction.findUnique({
      where: { id: req.params.id },
      include: {
        product: { select: productSummarySelect },
        liveSession: true,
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

    if (!auction || !isAuctionVisibleToUser(auction, res.locals.user)) {
      res.status(404).json({ message: "竞拍不存在或无权限" });
      return;
    }

    if (auction.status === "RUNNING" && auction.endTime && auction.endTime.getTime() <= Date.now()) {
      await settleExpiredAuction(auction);
      await emitAuctionSettlement(auction);
      const endedAuction = await prisma.auction.findUnique({
        where: { id: req.params.id },
        include: {
          product: { select: productSummarySelect },
          liveSession: true,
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
      res.json({ auction: toAuctionDtoForUser(endedAuction, res.locals.user) });
      return;
    }

    res.json({ auction: toAuctionDtoForUser(auction, res.locals.user) });
  })
);

// 主播基于商品创建并开始一场竞拍。
router.post(
  "/",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const productId = String(req.body.productId ?? "");
    const liveSessionId = req.body.liveSessionId ? String(req.body.liveSessionId) : null;

    const product = await prisma.product.findFirst({
      where: { id: productId, hostId: res.locals.user.id, status: "ACTIVE" }
    });

    if (!product) {
      res.status(404).json({ message: "商品不存在或无权限" });
      return;
    }

    const requestedDurationSeconds = Number(req.body.durationSeconds ?? product.durationSec);
    if (!Number.isFinite(requestedDurationSeconds) || requestedDurationSeconds <= 0) {
      res.status(400).json({ message: "竞拍时长无效" });
      return;
    }
    const durationSeconds = Math.max(30, Math.min(7200, Math.round(requestedDurationSeconds)));
    const maxDurationSec = Math.min(7200, durationSeconds + Math.max(0, product.autoExtendSec) * MAX_AUTO_EXTEND_COUNT);

    const running = await prisma.auction.findFirst({
      where: { productId, status: "RUNNING" }
    });

    if (running) {
      res.status(409).json({ message: "该商品已有正在进行的竞拍" });
      return;
    }

    let live: any = null;
    if (liveSessionId) {
      live = await prisma.liveSession.findFirst({
        where: { id: liveSessionId, hostId: res.locals.user.id, status: { in: ["LIVE", "PAUSED"] } },
        include: { products: true }
      });
      if (!live) {
        res.status(404).json({ message: "直播不存在或未开始" });
        return;
      }
      if (!live.products.some((item: any) => item.productId === product.id)) {
        res.status(400).json({ message: "该商品不在当前直播拍品队列中" });
        return;
      }
      if (live.currentProductId !== product.id) {
        res.status(409).json({ message: "开始竞拍只能对当前讲解商品使用" });
        return;
      }
      if (live.activeAuctionProductId) {
        res.status(409).json({ message: "同一时间只能有一个拍品正在竞拍" });
        return;
      }
      const finishedAuction = await prisma.auction.findFirst({
        where: { liveSessionId: live.id, productId: product.id, status: "ENDED" }
      });
      if (finishedAuction) {
        res.status(409).json({ message: "该拍品本场直播已完成竞拍，不能重复开拍" });
        return;
      }
    }

    const now = new Date();
    const auction = await prisma.auction.create({
      data: {
        productId: product.id,
        hostId: res.locals.user.id,
        liveSessionId,
        status: "RUNNING",
        startPrice: product.startPrice,
        currentPrice: product.startPrice,
        minIncrement: product.minIncrement,
        capPrice: product.capPrice,
        autoExtendSec: product.autoExtendSec,
        autoExtendCount: 0,
        maxAutoExtendCount: MAX_AUTO_EXTEND_COUNT,
        maxDurationSec,
        deposit: product.deposit,
        startTime: now,
        endTime: new Date(now.getTime() + durationSeconds * 1000)
      },
      include: {
        product: { select: productSummarySelect },
        liveSession: true,
        highestBidder: { select: { id: true, nickname: true } },
        _count: { select: { bids: true } }
      }
    });

    if (live) {
      await prisma.liveSession.update({
        where: { id: live.id },
        data: { activeAuctionProductId: product.id, currentProductId: product.id }
      });
    }

    await cacheAuctionState(auction);
    res.status(201).json({ auction: toAuctionDto(auction) });
    runAfterResponse(async () => {
      if (live) await emitLiveSessionState(live.id);
      await emitLiveAuctionsSoon();
      await emitAuctionState(auction.id);
    }, "emit_auction_started_failed");
  })
);

// 主播手动落锤结束竞拍。
router.post(
  "/:id/end",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const auction = await prisma.auction.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id },
      include: { product: { select: productSummarySelect }, liveSession: true, highestBidder: { select: { id: true, nickname: true } }, order: true, _count: { select: { bids: true } } }
    });

    if (!auction) {
      res.status(404).json({ message: "竞拍不存在或无权限" });
      return;
    }
    if (auction.status !== "RUNNING") {
      res.status(409).json({ message: "只有正在竞拍的拍品可以结束" });
      return;
    }

    const closed = await closeAuction(auction.id, new Date());

    if (closed && auction.liveSessionId) {
      await advanceLiveAfterAuction(auction.liveSessionId, auction.productId);
    }

    const ended = await prisma.auction.findUnique({
      where: { id: auction.id },
      include: { product: { select: productSummarySelect }, liveSession: true, highestBidder: { select: { id: true, nickname: true } }, order: true, _count: { select: { bids: true } } }
    });

    res.json({ auction: toAuctionDto(ended) });
    runAfterResponse(async () => {
      if (auction.liveSessionId) await emitLiveSessionState(auction.liveSessionId);
      await emitAuctionEnded(auction.id);
    }, "emit_auction_ended_failed");
  })
);

router.post(
  "/:id/cancel",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const auction = await prisma.auction.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id },
      include: { product: { select: productSummarySelect }, liveSession: true, highestBidder: { select: { id: true, nickname: true } }, _count: { select: { bids: true } } }
    });

    if (!auction) {
      res.status(404).json({ message: "竞拍不存在或无权限" });
      return;
    }
    if (auction.status !== "RUNNING") {
      res.status(409).json({ message: "只有正在竞拍的拍品可以取消" });
      return;
    }

    const cancelled = await prisma.auction.update({
      where: { id: auction.id },
      data: { status: "CANCELLED", endTime: new Date() },
      include: { product: { select: productSummarySelect }, liveSession: true, highestBidder: { select: { id: true, nickname: true } }, _count: { select: { bids: true } } }
    });

    if (auction.liveSessionId) {
      await advanceLiveAfterAuction(auction.liveSessionId, auction.productId);
    }

    res.json({ auction: toAuctionDto(cancelled), message: "竞拍已取消" });
    runAfterResponse(async () => {
      if (auction.liveSessionId) await emitLiveSessionState(auction.liveSessionId);
      await emitAuctionEnded(auction.id);
    }, "emit_auction_cancelled_failed");
  })
);

router.post(
  "/:id/extend",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const seconds = Math.max(10, Math.min(300, Number(req.body.seconds ?? 30)));
    const auction = await prisma.auction.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id, status: "RUNNING" }
    });

    if (!auction) {
      res.status(404).json({ message: "竞拍不存在、已结束或无权限" });
      return;
    }

    const base = auction.endTime && auction.endTime.getTime() > Date.now() ? auction.endTime : new Date();
    const nextEndTime = new Date(base.getTime() + seconds * 1000);
    if (auction.startTime && auction.maxDurationSec && nextEndTime.getTime() > auction.startTime.getTime() + auction.maxDurationSec * 1000) {
      res.status(409).json({ message: "延长后会超过本场竞拍最大时长" });
      return;
    }
    if (auction.autoExtendCount >= auction.maxAutoExtendCount) {
      res.status(409).json({ message: "本场竞拍延时次数已达上限" });
      return;
    }

    const updated = await prisma.auction.update({
      where: { id: auction.id },
      data: {
        endTime: nextEndTime,
        autoExtendCount: { increment: 1 }
      },
      include: {
        product: { select: productSummarySelect },
        liveSession: true,
        host: { select: { id: true, nickname: true } },
        highestBidder: { select: { id: true, nickname: true } },
        bids: {
          orderBy: { createdAt: "desc" },
          take: 20,
          include: { user: { select: { id: true, nickname: true } } }
        },
        _count: { select: { bids: true } }
      }
    });

    await cacheAuctionState(updated);
    res.json({ auction: toAuctionDto(updated), message: `已延长 ${seconds} 秒` });
    runAfterResponse(() => emitAuctionState(updated.id, "auction_extended"), "emit_auction_extended_failed");
  })
);

// 普通用户通过 HTTP 兜底出价。
router.post(
  "/:id/bids",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || !isPositiveDbInt(Math.round(amount)) || amount > DB_INT_MAX) {
      res.status(400).json({ message: "出价金额无效" });
      return;
    }

    const ip = getClientIp(req);
    const deviceId = getDeviceId(req);
    assertRateLimit(`bid:user:${res.locals.user.id}`, 1, 1_500, "出价太频繁，请稍后再试");
    assertRateLimit(`bid:ip:${ip}`, 200, 1_000, "出价太频繁，请稍后再试");
    assertRateLimit(`bid:device:${deviceId}`, 20, 1_000, "出价太频繁，请稍后再试");
    assertRateLimit(`bid:auction:${req.params.id}`, 200, 1_000, "当前出价人数较多，请稍后再试");

    const { lockId } = await acquireAuctionLock(req.params.id);

    try {
      const result = await placeAuctionBid(req.params.id, res.locals.user.id, amount).catch(async (error) => {
        if (error instanceof AuctionExpiredError) {
          await settleExpiredAuction(error.auction);
          await emitAuctionSettlement(error.auction);
        }
        throw error;
      });

      if (result.ended && result.auction) {
        await emitAuctionSettlement(result.auction);
        res.status(201).json({ auction: toAuctionDto(result.auction) });
        return;
      }

      if (!result.auction) {
        throw new Error("竞拍不存在");
      }

      await cacheAuctionState(result.auction);
      await emitAuctionState(result.auction.id, "bid_update");
      await emitLiveAuctionsSoon();

      res.status(201).json({ auction: toAuctionDto(result.auction) });
    } catch (error) {
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }
      const message = error instanceof Error ? error.message : "出价失败";
      res.status(400).json({ message });
    } finally {
      await releaseAuctionLock(req.params.id, lockId);
    }
  })
);

export default router;
