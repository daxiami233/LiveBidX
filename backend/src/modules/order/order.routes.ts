import { Router } from "express";
import { prisma } from "../../config/prisma.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { emitAuctionState } from "../../realtime/auctionGateway.js";
import { asyncHandler } from "../../utils/http.js";
import { OrderServiceError, payCustomerOrder } from "./order.service.js";
import { productSummarySelect } from "../product/product.select.js";
import { logger } from "../../utils/logger.js";

const router = Router();

const orderInclude = {
  address: true,
  product: { select: productSummarySelect },
  auction: {
    include: {
      liveSession: { select: { id: true, title: true } },
      host: { select: { id: true, nickname: true } },
      highestBidder: { select: { id: true, nickname: true } }
    }
  }
};

function runAfterResponse(task: () => Promise<void>, label: string) {
  void task().catch((error) => logger.error(label, { error }));
}

router.get(
  "/host",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (_req, res) => {
    const orders = await prisma.order.findMany({
      where: { auction: { hostId: res.locals.user.id } },
      orderBy: { createdAt: "desc" },
      include: orderInclude
    });

    res.json({ orders });
  })
);

router.get(
  "/my",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const orders = await prisma.order.findMany({
      where: { buyerId: res.locals.user.id },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      include: orderInclude
    });

    res.json({ orders });
  })
);

router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const role = res.locals.user.role;
    const order = await prisma.order.findFirst({
      where: {
        id: req.params.id,
        ...(role === "HOST" ? { auction: { hostId: res.locals.user.id } } : { buyerId: res.locals.user.id })
      },
      include: orderInclude
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }

    res.json({ order });
  })
);

// 普通用户支付自己的待支付订单。
router.post(
  "/:id/pay",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    try {
      const paidOrder = await payCustomerOrder(req.params.id, res.locals.user.id, orderInclude);
      res.json({ order: paidOrder, message: paidOrder.status === "PAID" ? "支付成功" : "订单已支付" });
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
  "/:id/cancel",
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

    const updated = await prisma.order.updateMany({
      where: { id: order.id, status: "PENDING_PAYMENT" },
      data: { status: "CANCELLED" }
    });
    if (updated.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }

    const cancelled = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude
    });

    res.json({ order: cancelled, message: "订单已取消" });
    runAfterResponse(() => emitAuctionState(cancelled.auctionId), "emit_order_cancelled_failed");
  })
);

router.post(
  "/:id/close",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, auction: { hostId: res.locals.user.id } },
      include: orderInclude
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }
    if (order.status !== "PENDING_PAYMENT") {
      res.status(409).json({ message: "只有待支付订单可以关闭" });
      return;
    }

    const updated = await prisma.order.updateMany({
      where: { id: order.id, status: "PENDING_PAYMENT" },
      data: { status: "CANCELLED" }
    });
    if (updated.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }

    const closed = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude
    });

    res.json({ order: closed, message: "订单已关闭" });
    runAfterResponse(() => emitAuctionState(closed.auctionId), "emit_order_closed_failed");
  })
);

router.post(
  "/:id/ship",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, auction: { hostId: res.locals.user.id } },
      include: orderInclude
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }
    if (order.status !== "PAID") {
      res.status(409).json({ message: "只有已支付订单可以发货" });
      return;
    }
    const company = typeof req.body.company === "string" ? req.body.company.trim() : "";
    const trackingNo = typeof req.body.trackingNo === "string" ? req.body.trackingNo.trim() : "";
    if (!company || !trackingNo) {
      res.status(400).json({ message: "物流公司和运单号不能为空" });
      return;
    }

    const updated = await prisma.order.updateMany({
      where: { id: order.id, status: "PAID" },
      data: {
        status: "SHIPPED",
        shippingCompany: company,
        trackingNo,
        shippedAt: new Date()
      }
    });
    if (updated.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }

    const shipped = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude
    });

    res.json({
      order: shipped,
      logistics: {
        company: shipped.shippingCompany,
        trackingNo: shipped.trackingNo,
        shippedAt: shipped.shippedAt
      },
      message: "发货成功"
    });
  })
);

router.post(
  "/:id/complete",
  requireAuth,
  requireRole("HOST"),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, auction: { hostId: res.locals.user.id } }
    });

    if (!order) {
      res.status(404).json({ message: "订单不存在或无权限" });
      return;
    }
    if (order.status !== "SHIPPED") {
      res.status(409).json({ message: "只有已发货订单可以完成" });
      return;
    }

    const updated = await prisma.order.updateMany({
      where: { id: order.id, status: "SHIPPED" },
      data: { status: "COMPLETED" }
    });
    if (updated.count === 0) {
      res.status(409).json({ message: "订单状态已变化，请刷新后重试" });
      return;
    }

    const completed = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude
    });

    res.json({ order: completed, message: "订单已完成" });
  })
);

export default router;
