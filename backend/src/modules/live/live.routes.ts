import { Router } from "express";
import { randomBytes } from "node:crypto";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { emitLiveAuctionsSoon, emitLiveEnded, emitLiveSessions, emitLiveSessionState, recordLiveMetricSnapshot } from "../../realtime/auctionGateway.js";
import { asyncHandler, parseTags, toDate } from "../../utils/http.js";
import { closeAuction } from "../auction/auction.service.js";
import { productSummarySelect } from "../product/product.select.js";
import { clearMobileLiveHallCache } from "../mobile/liveHallCache.js";
import { logger } from "../../utils/logger.js";

const router = Router();

const liveInclude = {
  products: {
    orderBy: { sortOrder: "asc" as const },
    take: 50,
    include: { product: { select: productSummarySelect } }
  },
  auctions: {
    orderBy: { createdAt: "desc" as const },
    take: 80,
    include: {
      product: { select: productSummarySelect },
      highestBidder: { select: { id: true, nickname: true } },
      order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
      _count: { select: { bids: true } }
    }
  },
  metricSnapshots: {
    orderBy: { sampledAt: "asc" as const },
    select: { sampledAt: true, onlineCount: true, bidderCount: true }
  }
};

function roomId() {
  return String(10000000 + Math.floor(Math.random() * 89999999));
}

function streamKey() {
  return `live_${randomBytes(12).toString("hex")}`;
}

function streamUrls(key: string) {
  return {
    pushUrl: `${env.stream.rtmpBaseUrl}/${key}`,
    playUrl: `${env.stream.hlsBaseUrl}/${key}.m3u8`
  };
}

function publicStreamInfo(live: {
  streamKey: string | null;
  pushUrl: string | null;
  playUrl: string | null;
  streamMode: string;
  mockVideoUrl: string | null;
  streamStatus: string;
}) {
  return {
    streamKey: live.streamKey,
    pushUrl: live.pushUrl,
    playUrl: live.playUrl,
    streamMode: live.streamMode,
    mockVideoUrl: live.mockVideoUrl,
    streamStatus: live.streamStatus
  };
}

async function ensureLiveStreamInfo(live: {
  id: string;
  streamKey: string | null;
  pushUrl: string | null;
  playUrl: string | null;
  streamMode: string;
  mockVideoUrl: string | null;
  streamStatus: string;
}) {
  if (live.streamKey && live.pushUrl && live.playUrl) return live;
  const nextStreamKey = live.streamKey ?? streamKey();
  const urls = streamUrls(nextStreamKey);
  return prisma.liveSession.update({
    where: { id: live.id },
    data: {
      streamKey: nextStreamKey,
      pushUrl: live.pushUrl ?? urls.pushUrl,
      playUrl: live.playUrl ?? urls.playUrl
    }
  });
}

function productIdsOf(live: { products?: Array<{ productId: string }> }) {
  return live.products?.map((item) => item.productId) ?? [];
}

function validateLiveText(title: string, tags: string[]) {
  if (title.length > 80) return "直播标题不能超过 80 个字符";
  if (tags.some((tag) => tag.length > 20)) return "直播标签不能超过 20 个字符";
  if (tags.length > 8) return "直播标签最多 8 个";
  return null;
}

function runAfterResponse(task: () => Promise<void>, label: string) {
  void task().catch((error) => logger.error(label, { error }));
}

async function invalidateLiveHall() {
  await clearMobileLiveHallCache();
}

function nextCurrentProductIdAfterRemoval(
  live: { products?: Array<{ productId: string }>; auctions?: Array<{ productId: string; status: string }> },
  removedProductId: string
) {
  const unavailableProductIds = new Set(
    (live.auctions ?? [])
      .filter((auction) => auction.status === "RUNNING" || auction.status === "ENDED")
      .map((auction) => auction.productId)
  );
  return productIdsOf(live).find((productId) => productId !== removedProductId && !unavailableProductIds.has(productId)) ?? null;
}

async function loadLive(id: string, hostId: string) {
  return prisma.liveSession.findFirst({
    where: { id, hostId },
    include: liveInclude
  });
}

router.get(
  "/",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (_req, res) => {
    const lives = await prisma.liveSession.findMany({
      where: { hostId: res.locals.user.id },
      orderBy: [{ status: "asc" }, { scheduledAt: "desc" }],
      take: 120,
      include: liveInclude
    });

    res.json({ lives });
  })
);

router.get(
  "/active",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (_req, res) => {
    const live = await prisma.liveSession.findFirst({
      where: { hostId: res.locals.user.id, status: { in: ["LIVE", "PAUSED"] } },
      include: liveInclude
    });

    res.json({ live });
  })
);

router.get(
  "/:id",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }

    res.json({ live });
  })
);

router.get(
  "/:id/metrics",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await prisma.liveSession.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id },
      include: { auctions: { select: { id: true } } }
    });

    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }

    const snapshots = await prisma.liveMetricSnapshot.findMany({
      where: { liveSessionId: live.id },
      orderBy: { sampledAt: "asc" }
    });

    if (snapshots.length) {
      res.json({
        points: snapshots.map((item) => ({
          time: item.sampledAt,
          onlineCount: item.onlineCount,
          bidderCount: item.bidderCount
        }))
      });
      return;
    }

    const bidderCount = live.auctions.length
      ? await prisma.bid.groupBy({
          by: ["userId"],
          where: { auctionId: { in: live.auctions.map((auction) => auction.id) } }
        }).then((rows) => rows.length)
      : 0;
    const start = live.startedAt ?? live.scheduledAt ?? live.createdAt;
    const end = live.endedAt ?? new Date();

    res.json({
      points: [
        { time: start, onlineCount: live.onlineCount, bidderCount },
        { time: end, onlineCount: live.onlineCount, bidderCount }
      ]
    });
  })
);

router.get(
  "/:id/stream-info",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await prisma.liveSession.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id }
    });
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }

    const withStreamInfo = await ensureLiveStreamInfo(live);
    res.json({ stream: publicStreamInfo(withStreamInfo) });
  })
);

router.post(
  "/:id/stream-key/regenerate",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await prisma.liveSession.findFirst({
      where: { id: req.params.id, hostId: res.locals.user.id }
    });
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "LIVE" || live.status === "PAUSED") {
      res.status(409).json({ message: "直播中不能重置串流密钥，请先结束直播" });
      return;
    }

    const nextStreamKey = streamKey();
    const urls = streamUrls(nextStreamKey);
    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: {
        streamKey: nextStreamKey,
        pushUrl: urls.pushUrl,
        playUrl: urls.playUrl,
        streamStatus: "未推流",
        streamStartedAt: null,
        streamEndedAt: null
      },
      include: liveInclude
    });

    res.json({ live: updated, stream: publicStreamInfo(updated) });
    runAfterResponse(async () => {
      await emitLiveSessions(res.locals.user.id);
      await invalidateLiveHall();
    }, "emit_live_stream_key_regenerated_failed");
  })
);

router.post(
  "/stream-hooks/publish",
  asyncHandler(async (req, res) => {
    if (env.stream.hookSecret && req.header("x-stream-hook-secret") !== env.stream.hookSecret && req.query.secret !== env.stream.hookSecret) {
      res.status(401).json({ message: "推流回调密钥无效" });
      return;
    }

    const key = String(req.body.stream ?? req.body.streamKey ?? "").trim();
    if (!key) {
      res.status(400).json({ message: "缺少 streamKey" });
      return;
    }

    const live = await prisma.liveSession.update({
      where: { streamKey: key },
      data: { streamStatus: "正常", networkStatus: "良好", streamStartedAt: new Date(), streamEndedAt: null },
      include: liveInclude
    }).catch(() => null);

    if (live) {
      runAfterResponse(async () => {
        await invalidateLiveHall();
        await emitLiveSessions(live.hostId);
        await emitLiveSessionState(live.id);
      }, "emit_live_stream_published_failed");
    }
    res.json({ code: 0 });
  })
);

router.post(
  "/stream-hooks/unpublish",
  asyncHandler(async (req, res) => {
    if (env.stream.hookSecret && req.header("x-stream-hook-secret") !== env.stream.hookSecret && req.query.secret !== env.stream.hookSecret) {
      res.status(401).json({ message: "推流回调密钥无效" });
      return;
    }

    const key = String(req.body.stream ?? req.body.streamKey ?? "").trim();
    if (!key) {
      res.status(400).json({ message: "缺少 streamKey" });
      return;
    }

    const live = await prisma.liveSession.update({
      where: { streamKey: key },
      data: { streamStatus: "未推流", streamEndedAt: new Date() },
      include: liveInclude
    }).catch(() => null);

    if (live) {
      runAfterResponse(async () => {
        await invalidateLiveHall();
        await emitLiveSessions(live.hostId);
        await emitLiveSessionState(live.id);
      }, "emit_live_stream_unpublished_failed");
    }
    res.json({ code: 0 });
  })
);

router.post(
  "/",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const title = String(req.body.title ?? "").trim();
    const scheduledAt = toDate(req.body.scheduledAt);
    const tags = parseTags(req.body.tags);
    const productIds: string[] = Array.isArray(req.body.productIds) ? req.body.productIds.map((id: unknown) => String(id)).filter(Boolean) : [];

    if (!title || !scheduledAt || tags.length === 0) {
      res.status(400).json({ message: "请填写直播标题、计划开播时间和直播标签" });
      return;
    }
    const validationMessage = validateLiveText(title, tags);
    if (validationMessage) {
      res.status(400).json({ message: validationMessage });
      return;
    }

    const validProducts = productIds.length ? await prisma.product.findMany({
      where: { id: { in: productIds }, hostId: res.locals.user.id, status: { in: ["DRAFT", "ACTIVE"] } },
      select: { id: true }
    }) : [];
    const validProductIds = productIds.filter((id: string, index: number, source: string[]) => source.indexOf(id) === index && validProducts.some((product) => product.id === id));

    const nextStreamKey = streamKey();
    const urls = streamUrls(nextStreamKey);
    const live = await prisma.liveSession.create({
      data: {
        hostId: res.locals.user.id,
        title,
        roomId: String(req.body.roomId ?? "").trim() || roomId(),
        scheduledAt,
        tags,
        coverImage: String(req.body.coverImage ?? "").trim() || null,
        streamKey: nextStreamKey,
        pushUrl: urls.pushUrl,
        playUrl: urls.playUrl,
        streamMode: String(req.body.streamMode ?? "SRS").trim() || "SRS",
        mockVideoUrl: String(req.body.mockVideoUrl ?? "").trim() || null,
        currentProductId: validProductIds[0] ?? null,
        products: {
          create: validProductIds.map((productId: string, index: number) => ({ productId, sortOrder: index }))
        }
      },
      include: liveInclude
    });

    if (validProductIds.length) {
      await prisma.product.updateMany({
        where: { id: { in: validProductIds }, hostId: res.locals.user.id, status: "DRAFT" },
        data: { status: "ACTIVE" }
      });
    }

    res.status(201).json({ live });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
    }, "emit_live_sessions_failed");
  })
);

router.patch(
  "/:id",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status !== "SCHEDULED") {
      res.status(409).json({ message: "只有待开播直播可以修改基础信息" });
      return;
    }

    let nextScheduledAt: Date | undefined;
    if (req.body.scheduledAt !== undefined) {
      const parsedScheduledAt = toDate(req.body.scheduledAt);
      if (!parsedScheduledAt) {
        res.status(400).json({ message: "计划开播时间无效" });
        return;
      }
      nextScheduledAt = parsedScheduledAt;
    }

    if (req.body.tags !== undefined && parseTags(req.body.tags).length === 0) {
      res.status(400).json({ message: "直播标签不能为空" });
      return;
    }
    const nextTitle = req.body.title === undefined ? live.title : String(req.body.title).trim();
    const nextTags = req.body.tags === undefined ? live.tags : parseTags(req.body.tags);
    const validationMessage = validateLiveText(nextTitle, nextTags);
    if (validationMessage) {
      res.status(400).json({ message: validationMessage });
      return;
    }

    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: {
        title: req.body.title === undefined ? undefined : nextTitle,
        scheduledAt: nextScheduledAt,
        tags: req.body.tags === undefined ? undefined : nextTags,
        coverImage: req.body.coverImage === undefined ? undefined : String(req.body.coverImage).trim() || null
      },
      include: liveInclude
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
    }, "emit_live_sessions_failed");
  })
);

router.delete(
  "/:id",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "LIVE" || live.status === "PAUSED") {
      res.status(409).json({ message: "直播中不能删除，请先结束直播" });
      return;
    }
    if (live.auctions.length) {
      res.status(409).json({ message: "该直播已有竞拍记录，不能删除，可在已结束列表查看历史数据" });
      return;
    }

    await prisma.$transaction([
      prisma.liveProduct.deleteMany({ where: { liveSessionId: live.id } }),
      prisma.liveSession.delete({ where: { id: live.id } })
    ]);

    res.json({ message: "直播场次已删除" });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
    }, "emit_live_sessions_failed");
  })
);

router.post(
  "/:id/products",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const productId = String(req.body.productId ?? "");
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "ENDED" || live.status === "CANCELLED") {
      res.status(409).json({ message: "已结束或已取消直播不能添加拍品" });
      return;
    }
    if (productIdsOf(live).includes(productId)) {
      res.status(409).json({ message: "该商品已在本场直播拍品队列中" });
      return;
    }

    const product = await prisma.product.findFirst({
      where: { id: productId, hostId: res.locals.user.id, status: { in: ["DRAFT", "ACTIVE"] } }
    });
    if (!product) {
      res.status(404).json({ message: "商品不存在、已下架或无权限" });
      return;
    }

    const maxSort = live.products.reduce((max, item) => Math.max(max, item.sortOrder), -1);
    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: {
        coverImage: live.coverImage ?? product.imageUrl,
        currentProductId: live.currentProductId ?? product.id,
        products: {
          create: {
            productId: product.id,
            sortOrder: maxSort + 1
          }
        }
      },
      include: liveInclude
    });

    if (product.status === "DRAFT") {
      await prisma.product.update({ where: { id: product.id }, data: { status: "ACTIVE" } });
    }

    res.status(201).json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
      if (updated.status === "LIVE" || updated.status === "PAUSED") await emitLiveSessionState(updated.id);
    }, "emit_live_product_added_failed");
  })
);

router.patch(
  "/:id/products/reorder",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const productIds: string[] = Array.isArray(req.body.productIds)
      ? req.body.productIds.map((id: unknown) => String(id)).filter(Boolean)
      : [];
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "ENDED" || live.status === "CANCELLED") {
      res.status(409).json({ message: "已结束或已取消直播不能调整拍品顺序" });
      return;
    }

    const currentProductIds = productIdsOf(live);
    const currentSet = new Set(currentProductIds);
    const nextSet = new Set(productIds);
    if (
      productIds.length !== currentProductIds.length
      || nextSet.size !== productIds.length
      || currentProductIds.some((productId) => !nextSet.has(productId))
      || productIds.some((productId) => !currentSet.has(productId))
    ) {
      res.status(400).json({ message: "拍品顺序必须包含当前直播队列中的全部商品" });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      await Promise.all(productIds.map((productId, sortOrder) => tx.liveProduct.updateMany({
        where: { liveSessionId: live.id, productId },
        data: { sortOrder }
      })));
      return tx.liveSession.findUniqueOrThrow({
        where: { id: live.id },
        include: liveInclude
      });
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
      if (updated.status === "LIVE" || updated.status === "PAUSED") await emitLiveSessionState(updated.id);
    }, "emit_live_products_reordered_failed");
  })
);

router.delete(
  "/:id/products/:productId",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "ENDED" || live.status === "CANCELLED") {
      res.status(409).json({ message: "已结束或已取消直播不能移除拍品" });
      return;
    }
    if (live.activeAuctionProductId === req.params.productId || live.auctions.some((auction) => auction.productId === req.params.productId && auction.status === "RUNNING")) {
      res.status(409).json({ message: "正在拍卖的商品不能移除" });
      return;
    }

    await prisma.liveProduct.deleteMany({ where: { liveSessionId: live.id, productId: req.params.productId } });
    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: {
        currentProductId: live.currentProductId === req.params.productId ? nextCurrentProductIdAfterRemoval(live, req.params.productId) : live.currentProductId
      },
      include: liveInclude
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessions(res.locals.user.id);
      if (updated.status === "LIVE" || updated.status === "PAUSED") await emitLiveSessionState(updated.id);
    }, "emit_live_product_removed_failed");
  })
);

router.post(
  "/:id/start",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live) {
      res.status(404).json({ message: "直播场次不存在或无权限" });
      return;
    }
    if (live.status === "ENDED" || live.status === "CANCELLED") {
      res.status(409).json({ message: "已结束或已取消的直播不能重新开播" });
      return;
    }

    const running = await prisma.liveSession.findFirst({
      where: { hostId: res.locals.user.id, status: { in: ["LIVE", "PAUSED"] }, id: { not: live.id } }
    });
    if (running) {
      res.status(409).json({ message: "当前已有直播进行中，请先结束当前直播" });
      return;
    }

    const firstProductId = live.currentProductId ?? (live.status === "SCHEDULED" ? productIdsOf(live)[0] ?? null : null);
    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: {
        status: "LIVE",
        startedAt: live.startedAt ?? new Date(),
        hostLastSeenAt: new Date(),
        hostDisconnectedAt: null,
        pausedAt: null,
        streamStatus: "未推流",
        networkStatus: "良好",
        currentProductId: firstProductId
      },
      include: liveInclude
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await recordLiveMetricSnapshot(updated.id, { onlineCount: updated.onlineCount, bidderCount: 0 });
      await emitLiveSessions(res.locals.user.id);
      await emitLiveSessionState(updated.id);
      await emitLiveAuctionsSoon();
    }, "emit_live_started_failed");
  })
);

router.post(
  "/:id/end",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live || (live.status !== "LIVE" && live.status !== "PAUSED")) {
      res.status(404).json({ message: "当前直播不存在或未开始" });
      return;
    }

    const runningAuctions = await prisma.auction.findMany({
      where: { liveSessionId: live.id, status: "RUNNING" },
      select: { id: true }
    });

    const endedAt = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      for (const auction of runningAuctions) {
        await tx.auction.updateMany({
          where: { id: auction.id, status: "RUNNING" },
          data: { status: "ENDED", endTime: endedAt }
        });
      }

      const auctionsWithWinners = runningAuctions.length
        ? await tx.auction.findMany({
            where: { id: { in: runningAuctions.map((auction) => auction.id) }, highestBidderId: { not: null } },
            include: { order: true, product: { select: { id: true, shippingFee: true } } }
          })
        : [];

      for (const auction of auctionsWithWinners) {
        if (auction.order || !auction.highestBidderId) continue;
        const shippingFee = Math.max(0, auction.product.shippingFee ?? 0);
        await tx.order.create({
          data: {
            auctionId: auction.id,
            productId: auction.productId,
            buyerId: auction.highestBidderId,
            amount: auction.currentPrice + shippingFee,
            shippingFee
          }
        });
      }

      return tx.liveSession.update({
        where: { id: live.id },
        data: {
          status: "ENDED",
          endedAt,
          activeAuctionProductId: null,
          currentProductId: null,
          hostDisconnectedAt: null,
          pausedAt: null,
          onlineCount: 0,
          networkStatus: "良好",
          streamStatus: "未推流"
        },
        include: liveInclude
      });
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await recordLiveMetricSnapshot(updated.id, { onlineCount: 0, bidderCount: 0 });
      await emitLiveSessions(res.locals.user.id);
      await emitLiveSessionState(updated.id);
      await emitLiveEnded(updated.id);
      await emitLiveAuctionsSoon();
    }, "emit_live_ended_failed");
  })
);

router.post(
  "/:id/current-product",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const productId = String(req.body.productId ?? "");
    const live = await loadLive(req.params.id, res.locals.user.id);
    if (!live || (live.status !== "LIVE" && live.status !== "PAUSED")) {
      res.status(404).json({ message: "直播不存在或未开始" });
      return;
    }
    if (live.activeAuctionProductId && live.activeAuctionProductId !== productId) {
      res.status(409).json({ message: "当前已有拍品正在竞拍，请先结束本轮" });
      return;
    }
    if (!productIdsOf(live).includes(productId)) {
      res.status(400).json({ message: "该商品不在当前直播拍品队列中" });
      return;
    }
    if (live.auctions.some((auction) => auction.productId === productId && auction.status === "ENDED")) {
      res.status(409).json({ message: "已结束的拍品不能重新设为当前拍品" });
      return;
    }

    const updated = await prisma.liveSession.update({
      where: { id: live.id },
      data: { currentProductId: productId },
      include: liveInclude
    });

    res.json({ live: updated });
    runAfterResponse(async () => {
      await invalidateLiveHall();
      await emitLiveSessionState(updated.id);
    }, "emit_current_product_failed");
  })
);

export default router;
