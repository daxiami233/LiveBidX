import { prisma } from "../../config/prisma.js";
import { DB_INT_MAX, isPositiveDbInt } from "../../utils/http.js";
import { calculateBidUpdate } from "./bidRules.js";
import { productSummarySelect } from "../product/product.select.js";

export type ExpiredAuctionInfo = {
  id: string;
  liveSessionId: string | null;
  productId: string;
};

export class AuctionExpiredError extends Error {
  auction: ExpiredAuctionInfo;

  constructor(auction: ExpiredAuctionInfo) {
    super("竞拍已结束");
    this.auction = auction;
  }
}

function includeAuctionDetail() {
  return {
    product: { select: productSummarySelect },
    host: { select: { id: true, nickname: true } },
    liveSession: true,
    highestBidder: { select: { id: true, nickname: true } },
    order: true,
    bids: {
      orderBy: { createdAt: "desc" as const },
      take: 20,
      include: { user: { select: { id: true, nickname: true } } }
    },
    _count: { select: { bids: true } }
  };
}

function orderAmount(bidAmount: number, shippingFee: number | null | undefined) {
  return bidAmount + Math.max(0, shippingFee ?? 0);
}

export async function closeAuction(auctionId: string, overrideEndTime?: Date) {
  return prisma.$transaction(async (tx) => {
    const result = await tx.auction.updateMany({
      where: { id: auctionId, status: { in: ["PENDING", "RUNNING"] } },
      data: {
        status: "ENDED",
        ...(overrideEndTime ? { endTime: overrideEndTime } : {})
      }
    });

    const fresh = await tx.auction.findUnique({
      where: { id: auctionId },
      include: { order: true, product: { select: { shippingFee: true } } }
    });

    if (result.count === 0 || !fresh) return fresh;

    if (fresh.highestBidderId && !fresh.order) {
      await tx.order.create({
        data: {
          auctionId: fresh.id,
          productId: fresh.productId,
          buyerId: fresh.highestBidderId,
          amount: orderAmount(fresh.currentPrice, fresh.product.shippingFee),
          shippingFee: fresh.product.shippingFee
        }
      });
    }

    return tx.auction.findUnique({
      where: { id: auctionId },
      include: { order: true }
    });
  });
}

export async function settleExpiredAuction(auction: ExpiredAuctionInfo) {
  const ended = await closeAuction(auction.id);
  if (ended && auction.liveSessionId) {
    await advanceLiveAfterAuction(auction.liveSessionId, auction.productId);
  }
  return ended;
}

export async function placeAuctionBid(auctionId: string, userId: string, amount: number, now = new Date()) {
  if (!Number.isFinite(amount) || !isPositiveDbInt(Math.round(amount)) || amount > DB_INT_MAX) {
    throw new Error("出价金额无效");
  }

  const result = await prisma.$transaction(async (tx) => {
    const auction = await tx.auction.findUnique({
      where: { id: auctionId }
    });

    if (!auction || auction.status !== "RUNNING") {
      throw new Error("竞拍未开始或已结束");
    }

    if (!auction.endTime || !auction.startTime) {
      throw new Error("竞拍时间未初始化");
    }

    if (auction.endTime.getTime() <= now.getTime()) {
      throw new AuctionExpiredError({ id: auction.id, liveSessionId: auction.liveSessionId, productId: auction.productId });
    }

    if (auction.highestBidderId === userId) {
      throw new Error("您当前已是最高出价者，无需再次加价");
    }

    if (auction.capPrice !== null && Math.round(amount) > auction.capPrice) {
      throw new Error(`出价不能超过封顶价 ${auction.capPrice}`);
    }

    const bidUpdate = calculateBidUpdate({
      amount,
      currentPrice: auction.currentPrice,
      minIncrement: auction.minIncrement,
      capPrice: auction.capPrice,
      startTime: auction.startTime,
      endTime: auction.endTime,
      autoExtendSec: auction.autoExtendSec,
      autoExtendCount: auction.autoExtendCount,
      maxAutoExtendCount: auction.maxAutoExtendCount,
      maxDurationSec: auction.maxDurationSec,
      now
    });

    const bid = await tx.bid.create({
      data: {
        auctionId: auction.id,
        userId,
        amount: bidUpdate.amount
      },
      include: { user: { select: { id: true, nickname: true } } }
    });

    const nextStatus = bidUpdate.capReached ? "ENDED" : "RUNNING";
    const updated = await tx.auction.updateMany({
      where: {
        id: auction.id,
        status: "RUNNING",
        endTime: { gt: now },
        currentPrice: auction.currentPrice
      },
      data: {
        status: nextStatus,
        currentPrice: bidUpdate.amount,
        highestBidderId: userId,
        endTime: bidUpdate.capReached ? now : bidUpdate.nextEndTime,
        autoExtendCount: bidUpdate.nextAutoExtendCount
      }
    });

    if (updated.count === 0) {
      throw new Error("竞拍状态已变化，请刷新后重试");
    }

    const updatedAuction = await tx.auction.findUnique({
      where: { id: auction.id },
      include: includeAuctionDetail()
    });
    if (!updatedAuction) throw new Error("竞拍不存在");

    if (bidUpdate.capReached && !updatedAuction.order) {
      await tx.order.create({
        data: {
          auctionId: updatedAuction.id,
          productId: updatedAuction.productId,
          buyerId: userId,
          amount: orderAmount(updatedAuction.currentPrice, updatedAuction.product.shippingFee),
          shippingFee: updatedAuction.product.shippingFee
        }
      });
    }

    const finalAuction = bidUpdate.capReached
      ? await tx.auction.findUnique({ where: { id: auction.id }, include: includeAuctionDetail() })
      : updatedAuction;

    return { auction: finalAuction, bid, ended: bidUpdate.capReached };
  });

  if (result.ended && result.auction?.liveSessionId) {
    await advanceLiveAfterAuction(result.auction.liveSessionId, result.auction.productId);
  }

  return result;
}

export async function nextAvailableProductId(liveSessionId: string, finishedProductId: string) {
  const live = await prisma.liveSession.findUnique({
    where: { id: liveSessionId },
    include: {
      products: { orderBy: { sortOrder: "asc" }, select: { productId: true } },
      auctions: { select: { productId: true, status: true } }
    }
  });

  if (!live) return null;

  const productIds = live.products.map((item) => item.productId);
  const finishedIndex = productIds.indexOf(finishedProductId);
  const unavailableProductIds = new Set(
    live.auctions
      .filter((auction) => auction.status === "ENDED" || auction.status === "RUNNING")
      .map((auction) => auction.productId)
  );

  return productIds.find((productId, index) => index > finishedIndex && !unavailableProductIds.has(productId))
    ?? productIds.find((productId) => !unavailableProductIds.has(productId))
    ?? null;
}

export async function advanceLiveAfterAuction(liveSessionId: string, finishedProductId: string) {
  const nextProductId = await nextAvailableProductId(liveSessionId, finishedProductId);
  return prisma.liveSession.update({
    where: { id: liveSessionId },
    data: {
      activeAuctionProductId: null,
      currentProductId: nextProductId
    }
  });
}
