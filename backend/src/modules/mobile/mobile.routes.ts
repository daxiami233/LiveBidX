import { Router } from "express";
import { prisma } from "../../config/prisma.js";
import { getRedis } from "../../config/redis.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { asyncHandler } from "../../utils/http.js";
import { emitAuctionState } from "../../realtime/auctionGateway.js";
import { assignCustomerOrderAddress, OrderServiceError, payCustomerOrder } from "../order/order.service.js";
import { liveHallCacheKey, liveHallCacheTtlSeconds } from "./liveHallCache.js";

const router = Router();

const productSelect = {
  id: true,
  title: true,
  imageUrl: true,
  startPrice: true,
  minIncrement: true,
  capPrice: true,
  durationSec: true,
  category: true,
  description: true,
  shippingFee: true
};

const featuredTags = ["水果生鲜", "海鲜水产", "休闲食品", "酒水饮料", "美妆个护", "家居日用", "数码家电", "珠宝饰品", "服饰鞋包"];
const phonePattern = /^1[3-9]\d{9}$/;

const orderInclude = {
  address: true,
  product: { select: productSelect },
  auction: {
    include: {
      liveSession: { select: { id: true, title: true, roomId: true } },
      bids: {
        orderBy: { amount: "desc" as const },
        take: 20,
        include: { user: { select: { id: true, nickname: true } } }
      }
    }
  }
};

function moneyValue(value: number | null | undefined, fallback = 0) {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function toneFromId(id: string) {
  const tones = ["ivory", "mint", "jade", "violet"];
  return tones[Math.abs([...id].reduce((sum, char) => sum + char.charCodeAt(0), 0)) % tones.length];
}

function statusToOrderLabel(status: string) {
  const map: Record<string, string> = {
    PENDING_PAYMENT: "待支付",
    PAID: "待发货",
    SHIPPED: "已发货",
    COMPLETED: "已完成",
    CANCELLED: "已取消"
  };
  return map[status] ?? "待支付";
}

function statusToBidLabel(status: string, won: boolean, hasBid: boolean) {
  if (status === "RUNNING") return "竞拍中";
  if (status === "CANCELLED") return "已取消";
  if (won) return "已拍中";
  if (hasBid) return "未拍中";
  return "已取消";
}

function unavailableProductIds(live: { auctions?: Array<{ productId: string; status: string }> }) {
  return new Set(
    (live.auctions ?? [])
      .filter((auction) => auction.status === "RUNNING" || auction.status === "ENDED")
      .map((auction) => auction.productId)
  );
}

function availableLiveProducts(live: { products?: Array<{ productId: string; product: any }>; auctions?: Array<{ productId: string; status: string }> }) {
  const unavailable = unavailableProductIds(live);
  return (live.products ?? []).filter((item) => !unavailable.has(item.productId));
}

function productDto(product: any) {
  return {
    id: product.id,
    name: product.title,
    lotNo: `Lot.${product.id.slice(-8)}`,
    description: product.description ?? undefined,
    imageUrl: product.imageUrl,
    imageTone: toneFromId(product.id),
    startPrice: product.startPrice,
    currentPrice: product.currentPrice ?? product.startPrice,
    nextPrice: (product.currentPrice ?? product.startPrice) + product.minIncrement,
    increment: product.minIncrement,
    capPrice: product.capPrice ?? product.currentPrice ?? product.startPrice,
    countdown: product.countdown ?? "即将开始",
    auctionEndTime: product.auctionEndTime ?? null,
    auctionStatus: product.auctionStatus ?? null,
    leader: product.leader ?? "-"
  };
}

function orderDto(order: any) {
  const hasLogistics = Boolean(order.shippingCompany && order.trackingNo);
  const paidAtText = order.status === "PENDING_PAYMENT" ? "待支付" : "已确认";

  return {
    id: order.id,
    status: statusToOrderLabel(order.status),
    liveTitle: order.auction?.liveSession?.title ?? "直播拍卖",
    product: productDto({
      ...order.product,
      currentPrice: order.amount - moneyValue(order.shippingFee),
      countdown: paidAtText
    }),
    goodsAmount: order.amount - moneyValue(order.shippingFee),
    shippingFee: moneyValue(order.shippingFee),
    paidAmount: order.amount,
    address: order.address ? {
      id: order.address.id,
      name: order.address.name,
      phone: order.address.phone,
      detail: order.address.detail,
      isDefault: order.address.isDefault
    } : undefined,
    logistics: hasLogistics ? {
      company: order.shippingCompany,
      trackingNo: order.trackingNo,
      steps: [
        { time: order.shippedAt ? order.shippedAt.toISOString() : order.updatedAt.toISOString(), text: "商家已发货，物流信息已同步" }
      ]
    } : undefined
  };
}

function auctionProductDto(auction: any) {
  return productDto({
    ...auction.product,
    currentPrice: auction.currentPrice,
    countdown: auction.status === "RUNNING" && auction.endTime ? formatCountdown(auction.endTime) : auction.status === "RUNNING" ? "竞拍中" : "已结束",
    auctionEndTime: auction.status === "RUNNING" ? auction.endTime?.toISOString?.() ?? auction.endTime : null,
    auctionStatus: auction.status,
    leader: auction.highestBidder?.nickname ?? "-"
  });
}

function formatCountdown(endTime: Date) {
  const remaining = Math.max(0, endTime.getTime() - Date.now());
  const totalSeconds = Math.floor(remaining / 1000);
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `00:${minutes}:${seconds}`;
}

function liveRoomDto(live: any) {
  const runningAuction = live.auctions.find((auction: any) => auction.status === "RUNNING");
  const availableProducts = availableLiveProducts(live);
  const selectedAvailableProduct = availableProducts.find((item: any) => item.productId === live.currentProductId)?.product;
  const currentProduct = runningAuction?.product
    ?? selectedAvailableProduct
    ?? availableProducts[0]?.product
    ?? null;

  return {
    id: live.id,
    title: live.title,
    hostId: live.hostId,
    merchant: live.host?.nickname ?? "商家",
    status: live.status === "LIVE" || live.status === "PAUSED" ? "live" : "upcoming",
    liveState: live.status,
    coverTone: toneFromId(live.id),
    viewers: String(Math.max(live.onlineCount, 0)),
    heatRank: live.status === "LIVE" ? "实时热拍" : live.status === "PAUSED" ? "等待恢复" : "预约中",
    soldCount: live.auctions.filter((auction: any) => auction.order).length,
    startsAt: live.status === "LIVE" ? "直播中" : live.status === "PAUSED" ? "等待恢复" : live.scheduledAt.toISOString(),
    playUrl: live.playUrl ?? null,
    streamMode: live.streamMode ?? "SRS",
    mockVideoUrl: live.mockVideoUrl ?? null,
    streamStatus: live.streamStatus ?? null,
    currentProduct: currentProduct ? productDto({
      ...currentProduct,
      currentPrice: runningAuction?.currentPrice ?? currentProduct.startPrice,
      countdown: runningAuction ? formatCountdown(runningAuction.endTime ?? new Date()) : "即将开始",
      auctionEndTime: runningAuction ? runningAuction.endTime?.toISOString?.() ?? runningAuction.endTime : null,
      auctionStatus: runningAuction?.status ?? null,
      leader: runningAuction?.highestBidder?.nickname ?? "-"
    }) : null,
    auctionId: runningAuction?.id ?? null,
    tags: live.tags ?? []
  };
}

async function getFollowingHostIds(userId: string) {
  const follows = await prisma.follow.findMany({
    where: { userId },
    select: { hostId: true }
  });

  return new Set(follows.map((item) => item.hostId));
}

function pageParams(query: Record<string, unknown>) {
  const page = Math.max(1, Number(query.page ?? 1));
  const pageSize = Math.max(1, Math.min(100, Number(query.pageSize ?? 50)));
  return { page, pageSize, skip: (page - 1) * pageSize };
}

async function readJsonCache<T>(key: string) {
  const redis = await getRedis();
  if (!redis) return null;

  const value = await redis.get(key);
  if (!value) return null;

  try {
    return JSON.parse(value) as T;
  } catch {
    await redis.del(key).catch(() => undefined);
    return null;
  }
}

async function writeJsonCache(key: string, value: unknown, ttlSeconds: number) {
  const redis = await getRedis();
  if (!redis) return;
  await redis.set(key, JSON.stringify(value), "EX", ttlSeconds).catch(() => undefined);
}

async function getLiveHallBaseRooms() {
  const cached = await readJsonCache<ReturnType<typeof liveRoomDto>[]>(liveHallCacheKey);
  if (cached) return cached;

  const lives = await prisma.liveSession.findMany({
    where: { status: { in: ["LIVE", "PAUSED", "SCHEDULED"] } },
    orderBy: [{ status: "asc" }, { scheduledAt: "asc" }],
    take: 80,
    include: {
      host: { select: { id: true, nickname: true } },
      products: { orderBy: { sortOrder: "asc" }, take: 12, include: { product: { select: productSelect } } },
      auctions: {
        where: { status: { in: ["RUNNING", "ENDED"] } },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: {
          product: { select: productSelect },
          highestBidder: { select: { id: true, nickname: true } },
          order: { select: { id: true } }
        }
      }
    }
  });

  const rooms = lives.map((live) => ({
    ...liveRoomDto(live),
    tags: live.tags ?? []
  }));
  await writeJsonCache(liveHallCacheKey, rooms, liveHallCacheTtlSeconds);
  return rooms;
}

function validateAddressInput(name: string, phone: string, detail: string) {
  if (!name || !phone || !detail) return "请填写完整收货地址";
  if (name.length > 30) return "收货人姓名不能超过 30 个字符";
  if (!phonePattern.test(phone)) return "请输入有效手机号";
  if (detail.length > 120) return "详细地址不能超过 120 个字符";
  return null;
}

router.get(
  "/following-hosts",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (_req, res) => {
    const follows = await prisma.follow.findMany({
      where: { userId: res.locals.user.id },
      include: {
        host: {
          select: { id: true, nickname: true, email: true, createdAt: true }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    const hostIds = follows.map((item) => item.hostId);
    const liveSessions = hostIds.length
      ? await prisma.liveSession.findMany({
          where: { hostId: { in: hostIds } },
          orderBy: [{ status: "asc" }, { scheduledAt: "desc" }],
          include: {
            host: { select: { id: true, nickname: true } },
            products: { orderBy: { sortOrder: "asc" }, take: 12, include: { product: { select: productSelect } } },
            auctions: {
              where: { status: { in: ["RUNNING", "ENDED"] } },
              orderBy: { createdAt: "desc" },
              take: 20,
              include: {
                product: { select: productSelect },
                highestBidder: { select: { id: true, nickname: true } },
                order: { select: { id: true } }
              }
            }
          }
        })
      : [];

    const rooms = liveSessions.map((live) => ({
      ...liveRoomDto(live),
      isFollowed: true
    }));

    res.json({
      follows: follows.map((item) => ({
        host: item.host,
        createdAt: item.createdAt,
        live: rooms.find((room) => room.hostId === item.hostId) ?? null
      }))
    });
  })
);

router.get(
  "/live-rooms",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const tab = String(req.query.tab ?? "全部");
    const tag = String(req.query.tag ?? "");
    const [baseRooms, followingHostIds, reminders] = await Promise.all([
      getLiveHallBaseRooms(),
      getFollowingHostIds(res.locals.user.id),
      prisma.liveReminder.findMany({
        where: { userId: res.locals.user.id },
        select: { liveSessionId: true }
      })
    ]);
    const remindedLiveIds = new Set(reminders.map((item) => item.liveSessionId));

    let rooms = baseRooms.map((room) => ({
      ...room,
      isFollowed: followingHostIds.has(room.hostId),
      isReminded: remindedLiveIds.has(room.id)
    }));

    if (tab === "关注") {
      rooms = rooms.filter((room) => room.isFollowed);
    }

    if (tag && tag !== "全部") {
      rooms = rooms.filter((room) => (room.tags ?? []).includes(tag));
    }

    res.json({ rooms, featuredTags });
  })
);

router.get(
  "/live-rooms/:id",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const live = await prisma.liveSession.findUnique({
      where: { id: req.params.id },
      include: {
        host: { select: { id: true, nickname: true } },
        products: { orderBy: { sortOrder: "asc" }, include: { product: { select: productSelect } } },
        auctions: {
          where: { status: { in: ["RUNNING", "ENDED"] } },
          orderBy: { createdAt: "desc" },
          take: 30,
          include: {
            product: { select: productSelect },
            highestBidder: { select: { id: true, nickname: true } },
            bids: {
              where: { auction: { status: "RUNNING" } },
              orderBy: { amount: "desc" },
              take: 20,
              include: { user: { select: { id: true, nickname: true } } }
            },
            order: { select: { id: true } }
          }
        }
      }
    });

    if (!live) {
      res.status(404).json({ message: "直播间不存在" });
      return;
    }

    const [followingHostIds, reminder] = await Promise.all([
      getFollowingHostIds(res.locals.user.id),
      prisma.liveReminder.findUnique({
        where: { userId_liveSessionId: { userId: res.locals.user.id, liveSessionId: live.id } },
        select: { id: true }
      })
    ]);
    const room = {
      ...liveRoomDto(live),
      isFollowed: followingHostIds.has(live.hostId),
      isReminded: Boolean(reminder)
    };
    const queue = availableLiveProducts(live).map((item: any) => productDto(item.product));
    const runningAuction = live.auctions.find((auction: any) => auction.status === "RUNNING");
    const ranking = Array.from((runningAuction?.bids ?? []).reduce((bestByUser: Map<string, any>, bid: any) => {
      const current = bestByUser.get(bid.userId);
      if (!current || bid.amount > current.amount) bestByUser.set(bid.userId, bid);
      return bestByUser;
    }, new Map<string, any>()).values()).sort((a: any, b: any) => b.amount - a.amount).map((bid: any, index: number) => ({
      rank: index + 1,
      user: bid.user.nickname,
      price: bid.amount,
      count: (runningAuction?.bids ?? []).filter((item: any) => item.userId === bid.userId).length,
      status: index === 0 ? "领先中" : "已被超越",
      mine: bid.userId === res.locals.user.id
    }));

    res.json({ room, queue, ranking, auction: runningAuction ?? null });
  })
);

router.get(
  "/follows",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (_req, res) => {
    const follows = await prisma.follow.findMany({
      where: { userId: res.locals.user.id },
      include: {
        host: {
          select: { id: true, nickname: true, email: true, createdAt: true }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    res.json({
      follows: follows.map((item) => ({
        host: item.host,
        createdAt: item.createdAt
      }))
    });
  })
);

router.post(
  "/follows/:hostId",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const hostId = String(req.params.hostId ?? "");
    if (!hostId) {
      res.status(400).json({ message: "关注目标无效" });
      return;
    }

    const host = await prisma.user.findFirst({
      where: { id: hostId, role: "HOST" },
      select: { id: true }
    });

    if (!host) {
      res.status(404).json({ message: "商家不存在" });
      return;
    }

    await prisma.follow.upsert({
      where: { userId_hostId: { userId: res.locals.user.id, hostId } },
      create: { userId: res.locals.user.id, hostId },
      update: {}
    });

    res.json({ message: "已关注" });
  })
);

router.delete(
  "/follows/:hostId",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const hostId = String(req.params.hostId ?? "");
    await prisma.follow.deleteMany({
      where: { userId: res.locals.user.id, hostId }
    });

    res.json({ message: "已取消关注" });
  })
);

router.get(
  "/reminders",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (_req, res) => {
    const reminders = await prisma.liveReminder.findMany({
      where: { userId: res.locals.user.id },
      select: { liveSessionId: true, createdAt: true },
      orderBy: { createdAt: "desc" }
    });

    res.json({ reminders });
  })
);

router.post(
  "/reminders/:liveSessionId",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const liveSessionId = String(req.params.liveSessionId ?? "");
    const live = await prisma.liveSession.findUnique({
      where: { id: liveSessionId },
      select: { id: true, status: true }
    });

    if (!live || live.status === "ENDED" || live.status === "CANCELLED") {
      res.status(404).json({ message: "直播不存在或已结束" });
      return;
    }

    await prisma.liveReminder.upsert({
      where: { userId_liveSessionId: { userId: res.locals.user.id, liveSessionId } },
      create: { userId: res.locals.user.id, liveSessionId },
      update: {}
    });

    res.json({ message: "已设置开播提醒", liveSessionId });
  })
);

router.delete(
  "/reminders/:liveSessionId",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    await prisma.liveReminder.deleteMany({
      where: { userId: res.locals.user.id, liveSessionId: String(req.params.liveSessionId ?? "") }
    });

    res.json({ message: "已取消提醒" });
  })
);

router.get(
  "/orders",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const { page, pageSize, skip } = pageParams(req.query);
    const where = { buyerId: res.locals.user.id };
    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: pageSize,
        include: orderInclude
      })
    ]);

    res.json({ orders: orders.map(orderDto), pagination: { page, pageSize, total } });
  })
);

router.get(
  "/orders/:id",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, buyerId: res.locals.user.id },
      include: orderInclude
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }

    res.json({ order: orderDto(order) });
  })
);

router.post(
  "/orders/:id/pay",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    try {
      const updated = await payCustomerOrder(req.params.id, res.locals.user.id, orderInclude);
      res.json({ order: orderDto(updated), message: "支付成功" });
    } catch (error) {
      if (error instanceof OrderServiceError) {
        res.status(error.statusCode).json({ message: error.message });
        return;
      }
      throw error;
    }
  })
);

router.post(
  "/orders/:id/address",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const addressId = String(req.body.addressId ?? "");
    try {
      const updated = await assignCustomerOrderAddress(req.params.id, res.locals.user.id, addressId, orderInclude);
      res.json({ order: orderDto(updated), message: "收货地址已更新" });
    } catch (error) {
      if (error instanceof OrderServiceError) {
        res.status(error.statusCode).json({ message: error.message });
        return;
      }
      throw error;
    }
  })
);

router.post(
  "/orders/:id/cancel",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, buyerId: res.locals.user.id },
      include: orderInclude
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }
    if (order.status !== "PENDING_PAYMENT") {
      res.status(409).json({ message: "只有待支付订单可以取消" });
      return;
    }

    const stateUpdate = await prisma.order.updateMany({
      where: { id: order.id, status: "PENDING_PAYMENT" },
      data: { status: "CANCELLED" }
    });
    if (stateUpdate.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }

    const updated = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude
    });

    await emitAuctionState(updated.auctionId);
    res.json({ order: orderDto(updated), message: "订单已取消" });
  })
);

router.post(
  "/orders/:id/complete",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({ where: { id: req.params.id, buyerId: res.locals.user.id } });
    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }
    if (order.status !== "SHIPPED") {
      res.status(409).json({ message: "只有已发货订单可以确认收货" });
      return;
    }
    const stateUpdate = await prisma.order.updateMany({
      where: { id: order.id, status: "SHIPPED" },
      data: { status: "COMPLETED" }
    });
    if (stateUpdate.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }
    const updated = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    res.json({ order: orderDto(updated), message: "已确认收货" });
  })
);

router.get(
  "/bid-history",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const { page, pageSize, skip } = pageParams(req.query);
    const where = { bids: { some: { userId: res.locals.user.id } } };
    const [total, auctions] = await Promise.all([
      prisma.auction.count({ where }),
      prisma.auction.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        skip,
        take: pageSize,
        include: {
          product: { select: productSelect },
          highestBidder: { select: { id: true, nickname: true } },
          bids: { where: { userId: res.locals.user.id }, orderBy: { createdAt: "desc" } }
        }
      })
    ]);

    res.json({
      items: auctions.map((auction) => {
        const myBid = auction.bids[0];
        return {
          id: auction.id,
          status: statusToBidLabel(auction.status, auction.highestBidderId === res.locals.user.id, auction.bids.length > 0),
          product: auctionProductDto(auction),
          myBid: myBid?.amount ?? auction.startPrice,
          bidCount: auction.bids.length
        };
      }),
      pagination: { page, pageSize, total }
    });
  })
);

router.get(
  "/addresses",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (_req, res) => {
    const addresses = await prisma.address.findMany({
      where: { userId: res.locals.user.id },
      orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }]
    });

    res.json({ addresses });
  })
);

router.post(
  "/addresses",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const name = String(req.body.name ?? "").trim();
    const phone = String(req.body.phone ?? "").trim();
    const detail = String(req.body.detail ?? "").trim();
    if (!name || !phone || !detail) {
      res.status(400).json({ message: "请填写完整收货地址" });
      return;
    }
    const validationMessage = validateAddressInput(name, phone, detail);
    if (validationMessage) {
      res.status(400).json({ message: validationMessage });
      return;
    }

    const count = await prisma.address.count({ where: { userId: res.locals.user.id } });
    const address = await prisma.address.create({
      data: { userId: res.locals.user.id, name, phone, detail, isDefault: count === 0 }
    });

    res.status(201).json({ address });
  })
);

router.patch(
  "/addresses/:id",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const address = await prisma.address.findFirst({ where: { id: req.params.id, userId: res.locals.user.id } });
    if (!address) {
      res.status(404).json({ message: "地址不存在或无权限" });
      return;
    }

    const nextName = req.body.name === undefined ? address.name : String(req.body.name).trim();
    const nextPhone = req.body.phone === undefined ? address.phone : String(req.body.phone).trim();
    const nextDetail = req.body.detail === undefined ? address.detail : String(req.body.detail).trim();
    const validationMessage = validateAddressInput(nextName, nextPhone, nextDetail);
    if (validationMessage) {
      res.status(400).json({ message: validationMessage });
      return;
    }

    const updated = await prisma.address.update({
      where: { id: address.id },
      data: {
        name: nextName,
        phone: nextPhone,
        detail: nextDetail
      }
    });

    res.json({ address: updated });
  })
);

router.post(
  "/addresses/:id/default",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const address = await prisma.address.findFirst({ where: { id: req.params.id, userId: res.locals.user.id } });
    if (!address) {
      res.status(404).json({ message: "地址不存在或无权限" });
      return;
    }

    await prisma.$transaction([
      prisma.address.updateMany({ where: { userId: res.locals.user.id }, data: { isDefault: false } }),
      prisma.address.update({ where: { id: address.id }, data: { isDefault: true } })
    ]);

    const addresses = await prisma.address.findMany({
      where: { userId: res.locals.user.id },
      orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }]
    });

    res.json({ addresses });
  })
);

export default router;
