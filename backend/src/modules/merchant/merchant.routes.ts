import { Router } from "express";
import type { Response } from "express";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { getRedis } from "../../config/redis.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { asyncHandler } from "../../utils/http.js";
import { productSummarySelect } from "../product/product.select.js";
import { logger } from "../../utils/logger.js";

const router = Router();
const insightCooldownMs = 5 * 60 * 1000;
const insightFallbackLimits = new Map<string, number>();

const productInclude = {
  liveItems: {
    include: {
      liveSession: { select: { id: true, title: true, status: true, scheduledAt: true } }
    }
  },
  auctions: {
    orderBy: { createdAt: "desc" as const },
    take: 1,
    include: {
      order: { select: { id: true, createdAt: true, status: true } },
      highestBidder: { select: { id: true, nickname: true } },
      _count: { select: { bids: true } }
    }
  }
};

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
  }
};

const orderInclude = {
  address: true,
  product: { select: productSummarySelect },
  auction: {
    include: {
      liveSession: { select: { id: true, title: true } },
      highestBidder: { select: { id: true, nickname: true } }
    }
  }
};

const auctionInclude = {
  product: { select: productSummarySelect },
  liveSession: { select: { id: true, title: true, roomId: true, status: true, scheduledAt: true } },
  highestBidder: { select: { id: true, nickname: true } },
  bids: {
    orderBy: { createdAt: "desc" as const },
    take: 20,
    include: { user: { select: { id: true, nickname: true } } }
  },
  order: { select: { id: true, buyerId: true, status: true, createdAt: true } },
  _count: { select: { bids: true } }
};

function toAuctionDto(auction: any) {
  return {
    ...auction,
    bidCount: auction._count?.bids ?? auction.bids?.length ?? 0,
    _count: undefined
  };
}

function writeSse(res: Response, event: string, data: unknown) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function getInsightCooldownUntil(key: string) {
  const redis = await getRedis();
  if (redis) {
    const value = await redis.get(key);
    return value ? Number(value) : 0;
  }

  const until = insightFallbackLimits.get(key) ?? 0;
  if (until && until <= Date.now()) {
    insightFallbackLimits.delete(key);
    return 0;
  }
  return until;
}

async function setInsightCooldownUntil(key: string, until: number) {
  const redis = await getRedis();
  if (redis) {
    const ttl = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    await redis.set(key, String(until), "EX", ttl).catch(() => undefined);
    return;
  }

  insightFallbackLimits.set(key, until);
}

function insightFallback(summary: any) {
  const topProduct = summary.topProducts?.[0]?.title;
  return [
    `本周期成交额为 ${summary.revenue} 元，成交订单 ${summary.orderCount} 单，直播场次 ${summary.liveCount} 场。`,
    topProduct ? `当前表现最好的拍品是「${topProduct}」，建议复盘其讲解节奏和上架时段。` : "当前暂无明确头部拍品，建议先积累一场完整直播的成交和出价数据。",
    `平均每场直播约 ${summary.avgOrdersPerLive} 单，峰值在线 ${summary.peakOnline} 人，可继续观察在线高峰与成交转化的对应关系。`
  ].join("\n");
}

async function streamLlmInsight(res: Response, summary: any, signal: AbortSignal) {
  if (!env.llm.baseUrl || !env.llm.apiKey) {
    writeSse(res, "delta", { text: insightFallback(summary) });
    writeSse(res, "done", {});
    return;
  }

  const baseUrl = env.llm.baseUrl.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.llm.apiKey}`
    },
    body: JSON.stringify({
      model: env.llm.model,
      stream: true,
      messages: [
        {
          role: "system",
          content: "你是直播电商经营分析助手。只输出中文纯文本，给出简洁、可执行的经营洞察，不要编造未提供的数据。不要使用 Markdown、标题符号、粗体、列表符号、编号列表或代码块。"
        },
        {
          role: "user",
          content: `请基于以下真实经营汇总生成 3-5 句自然段洞察和建议，每句单独换行，不要添加 Markdown 格式：${JSON.stringify(summary)}`
        }
      ]
    })
  });

  if (!response.ok || !response.body) {
    throw new Error(`LLM 请求失败：${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const text = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? "";
        if (text) writeSse(res, "delta", { text });
      } catch {
        continue;
      }
    }
  }

  writeSse(res, "done", {});
}

router.get(
  "/bootstrap",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (_req, res) => {
    const hostId = res.locals.user.id;
    const [products, lives, orders, auctions] = await Promise.all([
      prisma.product.findMany({
        where: { hostId },
        orderBy: { createdAt: "desc" },
        take: 200,
        include: productInclude
      }),
      prisma.liveSession.findMany({
        where: { hostId },
        orderBy: [{ status: "asc" }, { scheduledAt: "desc" }],
        take: 120,
        include: liveInclude
      }),
      prisma.order.findMany({
        where: { auction: { hostId } },
        orderBy: { createdAt: "desc" },
        take: 200,
        include: orderInclude
      }),
      prisma.auction.findMany({
        where: { hostId },
        orderBy: { createdAt: "desc" },
        take: 200,
        include: auctionInclude
      })
    ]);

    res.json({
      products,
      lives,
      orders,
      auctions: auctions.map(toAuctionDto)
    });
  })
);

router.post(
  "/insights/stream",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const start = new Date(String(req.body.start ?? ""));
    const end = new Date(String(req.body.end ?? ""));
    const rangeStart = Number.isNaN(start.getTime()) ? new Date(Date.now() - 6 * 86400000) : start;
    const rangeEnd = Number.isNaN(end.getTime()) ? new Date() : end;
    rangeEnd.setHours(23, 59, 59, 999);

    const hostId = res.locals.user.id;
    const rangeKey = `${rangeStart.toISOString().slice(0, 10)}:${rangeEnd.toISOString().slice(0, 10)}`;
    const insightKey = `merchant:insights:${hostId}:${rangeKey}`;
    const cooldownUntil = await getInsightCooldownUntil(insightKey);
    if (cooldownUntil && cooldownUntil > Date.now()) {
      res.status(429).json({ message: `经营建议每 5 分钟最多生成一次，请 ${Math.ceil((cooldownUntil - Date.now()) / 1000)} 秒后再试` });
      return;
    }
    const nextCooldownUntil = Date.now() + insightCooldownMs;
    await setInsightCooldownUntil(insightKey, nextCooldownUntil);

    const [orders, lives, auctions] = await Promise.all([
      prisma.order.findMany({
        where: {
          auction: { hostId },
          status: { not: "CANCELLED" },
          createdAt: { gte: rangeStart, lte: rangeEnd }
        },
        include: { product: { select: { title: true } } }
      }),
      prisma.liveSession.findMany({
        where: { hostId, scheduledAt: { lte: rangeEnd }, OR: [{ endedAt: null }, { endedAt: { gte: rangeStart } }] },
        select: { id: true, title: true, onlineCount: true, startedAt: true, endedAt: true, status: true }
      }),
      prisma.auction.findMany({
        where: { hostId, createdAt: { gte: rangeStart, lte: rangeEnd } },
        include: { product: { select: { title: true } }, _count: { select: { bids: true } } }
      })
    ]);

    const revenue = orders.reduce((sum, order) => sum + order.amount, 0);
    const topProducts = Array.from(orders.reduce((map, order) => {
      const key = order.productId;
      const current = map.get(key) ?? { title: order.product?.title ?? order.productId, revenue: 0, orders: 0 };
      current.revenue += order.amount;
      current.orders += 1;
      map.set(key, current);
      return map;
    }, new Map<string, { title: string; revenue: number; orders: number }>()).values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);
    const totalBids = auctions.reduce((sum, auction) => sum + auction._count.bids, 0);
    const summary = {
      range: { start: rangeStart.toISOString().slice(0, 10), end: rangeEnd.toISOString().slice(0, 10) },
      revenue,
      orderCount: orders.length,
      liveCount: lives.length,
      auctionCount: auctions.length,
      totalBids,
      avgBidsPerAuction: auctions.length ? Math.round((totalBids / auctions.length) * 10) / 10 : 0,
      avgOrdersPerLive: lives.length ? Math.round((orders.length / lives.length) * 10) / 10 : 0,
      peakOnline: lives.reduce((max, live) => Math.max(max, live.onlineCount), 0),
      topProducts
    };

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    writeSse(res, "summary", summary);
    writeSse(res, "meta", { generatedAt: new Date().toISOString(), cooldownUntil: nextCooldownUntil });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.llm.timeoutMs);
    req.on("close", () => controller.abort());

    try {
      await streamLlmInsight(res, summary, controller.signal);
    } catch (error) {
      logger.warn("llm_insight_stream_failed", { hostId, error });
      writeSse(res, "delta", { text: insightFallback(summary) });
      writeSse(res, "done", {});
      clearTimeout(timer);
      res.end();
    }
  })
);

export default router;
