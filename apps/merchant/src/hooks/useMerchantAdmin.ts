import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addProductToLiveSession,
  cancelAuctionById,
  closeOrderById,
  createAuction,
  createLive as createLiveRequest,
  createProduct,
  deleteLiveById,
  deleteProductById,
  endAuctionById,
  endLiveById,
  extendAuctionById,
  fetchMerchantBootstrap,
  fetchHostOrders,
  regenerateLiveStreamKey,
  reorderLiveProducts,
  removeProductFromLiveSession,
  resolveImageUrl,
  setCurrentLiveProduct,
  shipOrderById,
  startLiveById,
  updateLive,
  updateProduct,
  type BackendAuction,
  type BackendLiveSession,
  type BackendOrder,
  type BackendProduct
} from "../api/client";
import { createMerchantSocket } from "../api/realtime";
import type { BidRecord, CommentRecord, ConfirmState, LiveForm, LiveSession, ModalName, Notice, Order, PaymentStatus, Product, ProductForm, OrderStatus } from "../types/merchant";

const DEFAULT_PRODUCT_IMAGE = resolveImageUrl("/uploads/system/default-product.svg");
const AUTH_TOKEN_KEY = "livebidx.auth.token";

type SocketCallback = (response: { ok: boolean; message?: string }) => void;

function formatDateTime(value?: string | null) {
  if (!value) return "待设置";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).replace("T", " ").slice(0, 16);
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function secondsToClock(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return [hours, minutes, rest].map((item) => String(item).padStart(2, "0")).join(":");
}

function remainingText(auction?: BackendAuction) {
  if (!auction?.endTime || auction.status !== "RUNNING") return "-";
  return secondsToClock((new Date(auction.endTime).getTime() - Date.now()) / 1000);
}

function displayableImageUrl(imageUrl?: string | null) {
  const value = imageUrl?.trim();
  if (!value || value.startsWith("blob:") || value.startsWith("data:")) return DEFAULT_PRODUCT_IMAGE;
  return resolveImageUrl(value);
}

function auctionProgress(auction?: BackendAuction) {
  if (!auction?.startTime || !auction.endTime || auction.status !== "RUNNING") return auction?.status === "ENDED" ? 100 : 0;
  const start = new Date(auction.startTime).getTime();
  const end = new Date(auction.endTime).getTime();
  if (end <= start) return 100;
  return Math.max(0, Math.min(100, Math.round(((Date.now() - start) / (end - start)) * 100)));
}

function liveStatus(status: BackendLiveSession["status"]): LiveSession["status"] {
  if (status === "LIVE") return "直播中";
  if (status === "PAUSED") return "等待恢复";
  if (status === "ENDED") return "已结束";
  if (status === "CANCELLED") return "已取消";
  return "待开播";
}

function orderStatus(status: BackendOrder["status"]): OrderStatus {
  if (status === "PENDING_PAYMENT") return "待支付";
  if (status === "CANCELLED") return "已取消";
  if (status === "PAID") return "待发货";
  if (status === "SHIPPED") return "已发货";
  return "已完成";
}

function paymentStatus(status: BackendOrder["status"]): PaymentStatus {
  if (status === "CANCELLED") return "已取消";
  return status === "PAID" || status === "SHIPPED" || status === "COMPLETED" ? "已支付" : "待支付";
}

function latestAuctionFor(productId: string, auctions: BackendAuction[]) {
  return auctions
    .filter((auction) => auction.productId === productId)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
}

function runningAuctionFor(productId: string, auctions: BackendAuction[]) {
  return auctions.find((auction) => auction.productId === productId && auction.status === "RUNNING");
}

function hasEndedAuctionFor(productId: string, auctions: BackendAuction[]) {
  return auctions.some((auction) => auction.productId === productId && auction.status === "ENDED");
}

function toLiveSession(live: BackendLiveSession): LiveSession {
  const productIds = live.products?.map((item) => item.productId) ?? [];
  const peakOnline = Math.max(live.onlineCount, ...(live.metricSnapshots ?? []).map((item) => item.onlineCount));
  const peakBidders = Math.max(0, ...(live.metricSnapshots ?? []).map((item) => item.bidderCount));
  return {
    id: live.id,
    title: live.title,
    status: liveStatus(live.status),
    scheduledAt: formatDateTime(live.scheduledAt),
    startedAt: live.startedAt ? formatDateTime(live.startedAt) : undefined,
    endedAt: live.endedAt ? formatDateTime(live.endedAt) : undefined,
    durationText: live.startedAt && live.endedAt ? secondsToClock((new Date(live.endedAt).getTime() - new Date(live.startedAt).getTime()) / 1000) : "--:--:--",
    host: "当前主播",
    roomId: live.roomId,
    onlineCount: live.onlineCount,
    peakOnline,
    peakBidders,
    productIds,
    currentProductId: live.currentProductId ?? undefined,
    activeAuctionProductId: live.activeAuctionProductId ?? undefined,
    coverImage: displayableImageUrl(live.coverImage ?? live.products?.[0]?.product.imageUrl),
    streamKey: live.streamKey ?? undefined,
    pushUrl: live.pushUrl ?? undefined,
    playUrl: live.playUrl ?? undefined,
    streamMode: live.streamMode === "MOCK" ? "MOCK" : "SRS",
    mockVideoUrl: live.mockVideoUrl ?? undefined,
    tags: live.tags,
    networkStatus: live.networkStatus === "异常" ? "异常" : live.networkStatus === "一般" ? "一般" : "良好",
    streamStatus: live.streamStatus === "异常" ? "异常" : live.streamStatus === "正常" ? "正常" : "未推流"
  };
}

function toProduct(product: BackendProduct, lives: BackendLiveSession[], auctions: BackendAuction[]): Product {
  const latestAuction = latestAuctionFor(product.id, auctions) ?? product.auctions?.[0];
  const runningAuction = runningAuctionFor(product.id, auctions);
  const liveExplaining = lives.some((live) => live.status === "LIVE" && live.currentProductId === product.id && live.activeAuctionProductId !== product.id);
  const activeOrScheduledLive = lives.find((live) => ["LIVE", "SCHEDULED"].includes(live.status) && live.products?.some((item) => item.productId === product.id));

  let status: Product["status"];
  if (runningAuction) status = "竞拍中";
  else if (latestAuction?.status === "ENDED" && latestAuction.order) status = "已成交";
  else if (latestAuction?.status === "ENDED") status = "流拍";
  else if (liveExplaining) status = "讲解中";
  else if (product.status === "ARCHIVED") status = "已下架";
  else if (activeOrScheduledLive) status = activeOrScheduledLive.status === "LIVE" ? "待开拍" : "即将开拍";
  else status = "待上架";

  const currentPrice = runningAuction?.currentPrice ?? latestAuction?.currentPrice ?? product.startPrice;

  return {
    id: product.id,
    title: product.title,
    category: product.category,
    image: displayableImageUrl(product.imageUrl),
    description: product.description ?? "",
    startPrice: product.startPrice,
    increment: product.minIncrement,
    capPrice: product.capPrice ?? product.startPrice + product.minIncrement,
    currentPrice,
    bidCount: runningAuction?.bidCount ?? latestAuction?.bidCount ?? product.auctions?.[0]?.bidCount ?? 0,
    duration: Math.max(1, Math.round(product.durationSec / 60)),
    autoExtend: product.autoExtendSec,
    shippingFee: product.shippingFee,
    plannedTime: formatDateTime(product.plannedAt),
    remaining: runningAuction ? remainingText(runningAuction) : `${Math.max(1, Math.round(product.durationSec / 60))}分钟`,
    progress: auctionProgress(runningAuction ?? latestAuction),
    status,
    leader: runningAuction?.highestBidder?.nickname ?? latestAuction?.highestBidder?.nickname ?? undefined,
    soldAt: latestAuction?.order?.createdAt ? formatDateTime(latestAuction.order.createdAt) : undefined,
    orderId: latestAuction?.order?.id
  };
}

function toOrder(order: BackendOrder): Order {
  const shippingFee = Math.max(0, order.shippingFee ?? 0);
  return {
    id: order.id,
    productId: order.productId,
    productTitle: order.product?.title ?? order.productId,
    productImage: displayableImageUrl(order.product?.imageUrl),
    buyer: order.auction?.highestBidder?.nickname ?? order.buyerId,
    phone: order.address?.phone ?? "--",
    addressName: order.address?.name,
    addressPhone: order.address?.phone,
    addressDetail: order.address?.detail,
    amount: order.amount,
    bidAmount: Math.max(0, order.amount - shippingFee),
    shippingFee,
    liveSession: order.auction?.liveSession?.title ?? order.auctionId,
    createdAt: formatDateTime(order.createdAt),
    paymentStatus: paymentStatus(order.status),
    status: orderStatus(order.status),
    countdown: order.status === "PENDING_PAYMENT" ? "待支付" : undefined
  };
}

function productPayload(form: ProductForm) {
  return {
    title: form.title.trim(),
    category: form.category.trim(),
    imageUrl: form.image.trim() || DEFAULT_PRODUCT_IMAGE,
    description: form.description.trim(),
    startPrice: Number(form.startPrice),
    minIncrement: Number(form.increment),
    capPrice: Number(form.capPrice),
    durationSec: Math.max(1, Number(form.duration)) * 60,
    autoExtendSec: Number(form.autoExtend || 15),
    shipping: form.shipping,
    shippingFee: form.shipping === "包邮" ? 0 : Number(form.shippingFee)
  };
}

function tagsFromForm(value: string) {
  return value
    .split(/[，,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function useMerchantAdmin(enabled = true, currentPath = "") {
  const socketRef = useRef<ReturnType<typeof createMerchantSocket> | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<ReturnType<typeof toOrder>[]>([]);
  const [liveSessions, setLiveSessions] = useState<LiveSession[]>([]);
  const [auctions, setAuctions] = useState<BackendAuction[]>([]);
  const [bidRecords, setBidRecords] = useState<BidRecord[]>([]);
  const [comments, setComments] = useState<CommentRecord[]>([]);
  const [checkedPending, setCheckedPending] = useState<string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [modal, setModal] = useState<ModalName>(null);
  const [modalProduct, setModalProduct] = useState<Product | null>(null);
  const [modalOrderId, setModalOrderId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const backendProductsRef = useRef<BackendProduct[]>([]);
  const backendLivesRef = useRef<BackendLiveSession[]>([]);
  const backendAuctionsRef = useRef<BackendAuction[]>([]);
  const backendOrdersRef = useRef<BackendOrder[]>([]);
  const optimisticTempIdRef = useRef(0);
  const stateGenerationRef = useRef(0);

  const primaryResource = currentPath.startsWith("/orders")
    ? "orders"
    : currentPath.startsWith("/live")
      ? "lives"
      : currentPath.startsWith("/auction/products")
        ? "products"
        : "dashboard";

  function nextTempId(prefix: string) {
    optimisticTempIdRef.current += 1;
    return `${prefix}:${Date.now()}:${optimisticTempIdRef.current}`;
  }

  function getCurrentHostId() {
    const saved = localStorage.getItem("livebidx.auth.user");
    if (!saved) return "";
    try {
      const parsed = JSON.parse(saved) as { id?: string };
      return String(parsed.id ?? "");
    } catch {
      return "";
    }
  }

  function commitBackendState(nextProducts = backendProductsRef.current, nextLives = backendLivesRef.current, nextAuctions = backendAuctionsRef.current) {
    commitBackendStateWithOrders(nextProducts, nextLives, nextAuctions, backendOrdersRef.current);
  }

  function commitBackendStateWithOrders(
    nextProducts = backendProductsRef.current,
    nextLives = backendLivesRef.current,
    nextAuctions = backendAuctionsRef.current,
    nextOrders = backendOrdersRef.current
  ) {
    backendProductsRef.current = nextProducts;
    backendLivesRef.current = nextLives;
    backendAuctionsRef.current = nextAuctions;
    backendOrdersRef.current = nextOrders;
    setAuctions(nextAuctions);
    setLiveSessions(nextLives.map(toLiveSession));
    setProducts(nextProducts.map((product) => toProduct(product, nextLives, nextAuctions)));
    setOrders(nextOrders.map(toOrder));
    setBidRecords(nextAuctions.flatMap((auction) =>
      (auction.bids ?? []).map((bid): BidRecord => ({
        id: bid.id,
        productId: auction.productId,
        user: bid.user?.nickname ?? bid.userId,
        amount: bid.amount,
        time: formatDateTime(bid.createdAt).slice(11),
        status: auction.highestBidderId === bid.userId ? "领先" : "被超越"
      }))
    ));
  }

  function newerByUpdatedAt<T extends { id: string; updatedAt?: string; createdAt?: string }>(incoming: T, current?: T) {
    if (!current) return incoming;
    const incomingTime = new Date(incoming.updatedAt ?? incoming.createdAt ?? 0).getTime();
    const currentTime = new Date(current.updatedAt ?? current.createdAt ?? 0).getTime();
    return incomingTime >= currentTime ? incoming : current;
  }

  function latestRecords<T extends { id: string; updatedAt?: string; createdAt?: string }>(incoming: T[], current: T[]) {
    const currentById = new Map(current.map((item) => [item.id, item]));
    return incoming.map((item) => newerByUpdatedAt(item, currentById.get(item.id)));
  }

  function mergeBackendProduct(product: BackendProduct) {
    const exists = backendProductsRef.current.some((item) => item.id === product.id);
    const nextProducts = exists
      ? backendProductsRef.current.map((item) => (item.id === product.id ? product : item))
      : [product, ...backendProductsRef.current];
    commitBackendState(nextProducts);
  }

  function removeBackendProduct(productId: string) {
    commitBackendState(backendProductsRef.current.filter((item) => item.id !== productId));
  }

  function mergeBackendLive(live: BackendLiveSession) {
    const exists = backendLivesRef.current.some((item) => item.id === live.id);
    const nextLives = exists
      ? backendLivesRef.current.map((item) => (item.id === live.id ? newerByUpdatedAt(live, item) : item))
      : [live, ...backendLivesRef.current];
    commitBackendState(undefined, nextLives);
  }

  function mergeBackendAuction(auction: BackendAuction) {
    const exists = backendAuctionsRef.current.some((item) => item.id === auction.id);
    const nextAuctions = exists
      ? backendAuctionsRef.current.map((item) => (item.id === auction.id ? newerByUpdatedAt(auction, item) : item))
      : [auction, ...backendAuctionsRef.current];
    commitBackendState(undefined, undefined, nextAuctions);
  }

  function mergeBackendOrder(order: BackendOrder) {
    const exists = backendOrdersRef.current.some((item) => item.id === order.id);
    const nextOrders = exists
      ? backendOrdersRef.current.map((item) => (item.id === order.id ? newerByUpdatedAt(order, item) : item))
      : [order, ...backendOrdersRef.current];
    commitBackendStateWithOrders(undefined, undefined, undefined, nextOrders);
  }

  function restoreBackendState(snapshot: { products?: BackendProduct[]; lives?: BackendLiveSession[]; auctions?: BackendAuction[]; orders?: BackendOrder[] }) {
    commitBackendStateWithOrders(
      snapshot.products ?? backendProductsRef.current,
      snapshot.lives ?? backendLivesRef.current,
      snapshot.auctions ?? backendAuctionsRef.current,
      snapshot.orders ?? backendOrdersRef.current
    );
  }

  function snapshotBackendState() {
    return {
      products: [...backendProductsRef.current],
      lives: [...backendLivesRef.current],
      auctions: [...backendAuctionsRef.current],
      orders: [...backendOrdersRef.current]
    };
  }

  function productFromFormSnapshot(id: string, form: ProductForm, previous?: BackendProduct): BackendProduct {
    const payload = productPayload(form);
    const now = new Date().toISOString();
    return {
      id,
      hostId: previous?.hostId ?? getCurrentHostId(),
      title: String(payload.title),
      category: String(payload.category),
      imageUrl: String(payload.imageUrl),
      description: String(payload.description || "") || null,
      startPrice: Number(payload.startPrice),
      deposit: previous?.deposit ?? 0,
      minIncrement: Number(payload.minIncrement),
      capPrice: Number(payload.capPrice),
      durationSec: Number(payload.durationSec),
      autoExtendSec: Number(payload.autoExtendSec),
      shippingFee: Number(payload.shippingFee),
      plannedAt: previous?.plannedAt ?? null,
      estimate: previous?.estimate ?? null,
      status: previous?.status ?? "DRAFT",
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      liveItems: previous?.liveItems,
      auctions: previous?.auctions
    };
  }

  function liveFromFormSnapshot(id: string, form: LiveForm, productIds: string[], previous?: BackendLiveSession): BackendLiveSession {
    const now = new Date().toISOString();
    const productsById = new Map(backendProductsRef.current.map((product) => [product.id, product]));
    return {
      id,
      hostId: previous?.hostId ?? getCurrentHostId(),
      title: form.title.trim(),
      roomId: form.roomId.trim() || previous?.roomId || "生成中",
      status: previous?.status ?? "SCHEDULED",
      scheduledAt: form.scheduledAt,
      startedAt: previous?.startedAt ?? null,
      endedAt: previous?.endedAt ?? null,
      coverImage: previous?.coverImage ?? null,
      tags: tagsFromForm(form.tags),
      onlineCount: previous?.onlineCount ?? 0,
      networkStatus: previous?.networkStatus ?? "良好",
      streamStatus: previous?.streamStatus ?? "未推流",
      currentProductId: previous?.currentProductId ?? productIds[0] ?? null,
      activeAuctionProductId: previous?.activeAuctionProductId ?? null,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      products: productIds.map((productId, index) => {
        const product = productsById.get(productId);
        return {
          productId,
          sortOrder: index,
          product: product ?? productFromFormSnapshot(productId, {
            title: "加载中",
            category: "",
            image: DEFAULT_PRODUCT_IMAGE,
            description: "",
            startPrice: "1",
            increment: "1",
            capPrice: "2",
            duration: "5",
            autoExtend: "15",
            shipping: "包邮",
            shippingFee: "0"
          })
        };
      }),
      auctions: previous?.auctions ?? []
    };
  }

  function notify(text: string, tone: Notice["tone"] = "success") {
    setNotice({ id: Date.now(), text, tone });
  }

  const refreshData = useCallback(async () => {
    const generation = ++stateGenerationRef.current;
    try {
      const { products, lives, orders, auctions } = await fetchMerchantBootstrap();
      if (generation !== stateGenerationRef.current) return;
      commitBackendStateWithOrders(products, lives, auctions, orders);
    } catch (error) {
      notify(error instanceof Error ? error.message : "加载数据库数据失败", "danger");
    }
  }, []);

  const refreshInitialData = useCallback(async () => {
    const generation = ++stateGenerationRef.current;
    try {
      if (primaryResource === "orders") {
        const orderData = await fetchHostOrders();
        if (generation !== stateGenerationRef.current) return;
        commitBackendStateWithOrders(undefined, undefined, undefined, orderData.orders);
      } else if (primaryResource === "lives") {
        const { lives, products, auctions, orders } = await fetchMerchantBootstrap();
        if (generation !== stateGenerationRef.current) return;
        commitBackendStateWithOrders(products, lives, auctions, orders);
      } else {
        const { products, lives, auctions, orders } = await fetchMerchantBootstrap();
        if (generation !== stateGenerationRef.current) return;
        commitBackendStateWithOrders(products, lives, auctions, orders);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "加载数据库数据失败", "danger");
    }
  }, [primaryResource, refreshData]);

  async function refreshDataNow() {
    const generation = ++stateGenerationRef.current;
    const { products, lives, orders, auctions } = await fetchMerchantBootstrap();
    if (generation !== stateGenerationRef.current) return;
    commitBackendStateWithOrders(products, lives, auctions, orders);
  }

  async function refreshOrders() {
    const orderData = await fetchHostOrders();
    commitBackendStateWithOrders(
      backendProductsRef.current,
      backendLivesRef.current,
      backendAuctionsRef.current,
      orderData.orders
    );
  }

  useEffect(() => {
    if (!enabled) return;
    refreshInitialData();
  }, [enabled, refreshInitialData]);

  useEffect(() => {
    if (!enabled) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      return;
    }

    const disconnect = () => {
      socketRef.current?.disconnect();
      socketRef.current = null;
    };

    const connect = () => {
      disconnect();
      const token = localStorage.getItem(AUTH_TOKEN_KEY);
      if (!token) return;

      const socket = createMerchantSocket(token);
      socketRef.current = socket;
      socket.on("connect", () => {
        socket.emit("join_host_dashboard", {}, () => undefined);
      });
      socket.on("live_sessions", ({ lives }: { lives?: BackendLiveSession[] }) => {
        if (!lives) return;
        commitBackendState(undefined, latestRecords(lives, backendLivesRef.current));
      });
      socket.on("live_session_state", ({ live }: { live?: BackendLiveSession }) => {
        if (live) mergeBackendLive(live);
      });
      socket.on("auction_state", ({ auction }: { auction?: BackendAuction }) => {
        if (auction) mergeBackendAuction(auction);
      });
      socket.on("auction_extended", ({ auction }: { auction?: BackendAuction }) => {
        if (auction) mergeBackendAuction(auction);
      });
      socket.on("bid_update", ({ auction }: { auction?: BackendAuction }) => {
        if (auction) mergeBackendAuction(auction);
      });
      socket.on("auction_ended", ({ auction, live }: { auction?: BackendAuction; live?: BackendLiveSession }) => {
        if (auction) mergeBackendAuction(auction);
        if (live) mergeBackendLive(live);
        if (auction?.order) {
          refreshOrders().catch((error) => {
            notify(error instanceof Error ? error.message : "订单数据刷新失败", "danger");
          });
        }
      });
      socket.on("viewer_count_update", ({ liveSessionId, viewerCount }: { auctionId?: string; liveSessionId?: string; viewerCount: number }) => {
        if (!liveSessionId) return;
        const nextLives = backendLivesRef.current.map((live) => live.id === liveSessionId ? { ...live, onlineCount: viewerCount } : live);
        commitBackendState(undefined, nextLives);
      });
      socket.on("chat_message", ({ message }: { message: { id: string; nickname: string; content: string; role?: string } }) => {
        setComments((current) => current.some((item) => item.id === message.id) ? current : [
          { id: message.id, user: message.role === "HOST" ? "主播" : message.nickname, text: message.content },
          ...current
        ].slice(0, 80));
      });
      socket.on("chat_history", ({ messages }: { messages: Array<{ id: string; nickname: string; content: string; role?: string }> }) => {
        setComments(messages.map((message) => ({
          id: message.id,
          user: message.role === "HOST" ? "主播" : message.nickname,
          text: message.content
        })).reverse());
      });
      socket.on("connect_error", (error) => {
        notify(error.message || "实时连接失败", "warning");
      });
      socket.connect();
    };

    connect();
    window.addEventListener("livebidx-auth-changed", connect);

    return () => {
      window.removeEventListener("livebidx-auth-changed", connect);
      disconnect();
    };
  }, [enabled, refreshData]);

  const activeLive = useMemo(() => liveSessions.find((item) => item.status === "直播中") ?? liveSessions.find((item) => item.status === "等待恢复") ?? null, [liveSessions]);
  const currentLive = activeLive ?? liveSessions.find((item) => item.status === "待开播") ?? liveSessions[0] ?? null;
  const activeAuctionProduct = useMemo(() => {
    if (!activeLive?.activeAuctionProductId) return null;
    return products.find((item) => item.id === activeLive.activeAuctionProductId) ?? null;
  }, [activeLive, products]);
  const currentExplainProduct = useMemo(() => {
    if (!activeLive?.currentProductId) return null;
    return products.find((item) => item.id === activeLive.currentProductId) ?? null;
  }, [activeLive, products]);

  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || !activeLive?.id) return;
    socket.emit("join_live_session", { liveSessionId: activeLive.id }, () => undefined);
    return () => {
      socket.emit("leave_live_session", { liveSessionId: activeLive.id });
    };
  }, [activeLive?.id]);

  useEffect(() => {
    const socket = socketRef.current;
    const auctionId = activeAuctionProduct ? runningAuctionId(activeAuctionProduct.id) : null;
    if (!socket || !auctionId) return;
    socket.emit("join_auction", { auctionId }, () => undefined);
    return () => {
      socket.emit("leave_auction", { auctionId });
    };
  }, [activeAuctionProduct?.id, auctions]);

  function requestConfirm(confirm: ConfirmState) {
    setConfirmState(confirm);
  }

  function closeConfirm() {
    setConfirmState(null);
  }

  function runConfirmed() {
    const action = confirmState?.onConfirm;
    setConfirmState(null);
    action?.();
  }

  async function runPendingAction<T>(actionId: string, task: () => Promise<T>) {
    if (pendingAction) throw new Error("当前操作正在处理中，请稍后");
    setPendingAction(actionId);
    try {
      return await task();
    } finally {
      setPendingAction((current) => (current === actionId ? null : current));
    }
  }

  function openModal(name: ModalName, product?: Product, orderId?: string) {
    setModal(name);
    setModalProduct(product ?? null);
    setModalOrderId(orderId ?? null);
  }

  function closeModal() {
    setModal(null);
    setModalProduct(null);
    setModalOrderId(null);
  }

  function createLive() {
    return currentLive?.id;
  }

  async function saveLive(id: string | undefined, form: LiveForm, productIds: string[] = []) {
    const title = form.title.trim();
    if (!title || !form.scheduledAt.trim()) {
      notify("请填写直播标题和计划开播时间", "warning");
      return false as const;
    }

    const actionId = id ? `save-live:${id}` : "save-live:new";
    const snapshot = snapshotBackendState();
    let savedLiveId = id ?? "";

    try {
      const payload = {
        title,
        scheduledAt: form.scheduledAt,
        tags: form.tags,
        roomId: form.roomId.trim() || undefined,
        productIds
      };
      await runPendingAction(actionId, async () => {
        const result = id ? await updateLive(id, payload) : await createLiveRequest(payload);
        savedLiveId = result.live.id;
        mergeBackendLive(result.live);
        await refreshDataNow();
        notify(id ? "直播信息已保存" : "直播已创建，拍品队列已绑定");
      });
      return savedLiveId;
    } catch (error) {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "保存直播失败", "danger");
      return false as const;
    }
  }

  function deleteLive(id: string) {
    const live = liveSessions.find((item) => item.id === id);
    if (!live) return;
    if (live.status === "直播中" || live.status === "等待恢复") {
      notify("直播中场次不能删除，请先结束直播", "danger");
      return;
    }

    requestConfirm({
      title: "删除直播",
      message: `确认删除「${live.title}」吗？删除后该场次不会再出现在直播管理列表中。`,
      tone: "danger",
      confirmText: "确认删除",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          commitBackendStateWithOrders(snapshot.products, snapshot.lives.filter((item) => item.id !== id), snapshot.auctions, snapshot.orders);
          await runPendingAction(`delete-live:${id}`, async () => {
            await deleteLiveById(id);
            await refreshDataNow();
            notify("直播已删除", "warning");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "删除直播失败", "danger");
        }
      }
    });
  }

  function startLive(liveId?: string, onStarted?: () => void) {
    const targetLive = liveId
      ? liveSessions.find((item) => item.id === liveId) ?? backendLivesRef.current.find((item) => item.id === liveId)
      : currentLive;
    if (!targetLive) return false;
    const backendLive = backendLivesRef.current.find((item) => item.id === targetLive.id);

    if (liveId && !backendLive) {
      notify("直播场次已更新，请重新打开页面后再开始", "warning");
      return false;
    }

    requestConfirm({
      title: "开始直播",
      message: "开始后将显示直播画面、拍品队列、评论区和实时出价。离开控制台不会结束直播。",
      confirmText: "开始直播",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`start-live:${targetLive.id}`, async () => {
            const result = await startLiveById(targetLive.id);
            mergeBackendLive(result.live);
            await refreshDataNow();
            notify("直播已开始，控制台已进入实时模式");
            onStarted?.();
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "开始直播失败", "danger");
        }
      }
    });
    return true;
  }

  function endLive(liveId?: string) {
    const live = liveSessions.find((item) => item.id === liveId) ?? activeLive;
    if (!live || (live.status !== "直播中" && live.status !== "等待恢复")) {
      notify("当前没有正在进行的直播", "warning");
      return false;
    }

    requestConfirm({
      title: "结束直播",
        message: "结束后直播画面、评论和出价会停止，场次进入已结束。",
      tone: "danger",
      confirmText: "确认结束",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`end-live:${live.id}`, async () => {
            const result = await endLiveById(live.id);
            mergeBackendLive(result.live);
            await refreshDataNow();
            notify("直播已结束，当前场次已进入数据复盘");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "结束直播失败", "danger");
        }
      }
    });
    return true;
  }

  function regenerateStreamKey(liveId: string) {
    const live = liveSessions.find((item) => item.id === liveId);
    if (!live) return false;
    if (live.status === "直播中" || live.status === "等待恢复") {
      notify("直播中不能重置串流密钥，请先结束直播", "warning");
      return false;
    }

    requestConfirm({
      title: "重置串流密钥",
      message: "重置后旧的 OBS 推流地址会立即失效，需要复制新的串流密钥重新配置。",
      tone: "warning",
      confirmText: "确认重置",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`regenerate-stream-key:${liveId}`, async () => {
            const result = await regenerateLiveStreamKey(liveId);
            mergeBackendLive(result.live);
            await refreshDataNow();
            notify("串流密钥已重置");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "重置串流密钥失败", "danger");
        }
      }
    });
    return true;
  }

  function selectProductForLive(id: string) {
    if (!activeLive) {
      notify("请先开始直播，再选择当前讲解商品", "warning");
      return false;
    }
    if (activeLive.activeAuctionProductId) {
      notify("当前已有拍品正在竞拍，请先结束本轮", "warning");
      return false;
    }
    if (hasEndedAuctionFor(id, auctions)) {
      notify("已结束的拍品不能重新设为当前拍品", "warning");
      return false;
    }

    const snapshot = snapshotBackendState();
    runPendingAction(`select-product:${id}`, async () => {
      const result = await setCurrentLiveProduct(activeLive.id, id);
      mergeBackendLive(result.live);
      await refreshDataNow();
      notify("已切换为当前讲解商品");
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "切换讲解商品失败", "danger");
    });
    return true;
  }

  function startAuction(id: string) {
    if (!activeLive) {
      notify("请先开始直播，再开始竞拍", "warning");
      return false;
    }
    if (activeLive.activeAuctionProductId) {
      notify("当前已有拍品正在竞拍，请先结束本轮", "warning");
      return false;
    }
    if (activeLive.currentProductId !== id) {
      notify("只能开始当前拍品的竞拍，请先从队列切换当前拍品", "warning");
      return false;
    }
    if (hasEndedAuctionFor(id, auctions)) {
      notify("已结束的拍品不能重复开拍", "warning");
      return false;
    }

    const snapshot = snapshotBackendState();
    runPendingAction(`start-auction:${id}`, async () => {
      const result = await createAuction(id, activeLive.id, (products.find((item) => item.id === id)?.duration ?? 5) * 60);
      mergeBackendAuction(result.auction);
      await refreshDataNow();
      notify("竞拍已开始，直播间已广播当前拍品");
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "开始竞拍失败", "danger");
    });
    return true;
  }

  function explainProduct(id: string) {
    return selectProductForLive(id);
  }

  function deleteProduct(id: string) {
    const product = products.find((item) => item.id === id);
    if (!product) return;
    requestConfirm({
      title: "删除商品",
      message: "确认删除该商品吗？已有竞拍记录的商品会由后端保留历史数据。",
      tone: "danger",
      confirmText: "删除",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          removeBackendProduct(id);
          await runPendingAction(`delete-product:${id}`, async () => {
            const result = await deleteProductById(id);
            if ("product" in result && result.product && result.mode === "ARCHIVED") {
              mergeBackendProduct(result.product);
            }
            await refreshDataNow();
            notify("商品已删除或下架", "warning");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "删除商品失败", "danger");
        }
      }
    });
  }

  async function saveProduct(form: ProductForm, productId?: string) {
    const startPrice = Number(form.startPrice);
    const increment = Number(form.increment);
    const capPrice = Number(form.capPrice);
    const duration = Number(form.duration);
    const autoExtend = Number(form.autoExtend);
    const shippingFee = Number(form.shippingFee);

    if (!form.title.trim()) return notify("商品标题不能为空", "danger"), false;
    if (!form.category) return notify("商品类目不能为空", "danger"), false;
    if (!form.image) return notify("商品主图不能为空", "danger"), false;
    if (Number.isNaN(startPrice) || startPrice <= 0) return notify("起拍价必须大于 0", "danger"), false;
    if (Number.isNaN(increment) || increment <= 0) return notify("加价幅度必须大于 0", "danger"), false;
    if (Number.isNaN(capPrice) || capPrice <= startPrice) return notify("封顶价必须大于起拍价", "danger"), false;
    if (Number.isNaN(duration) || duration <= 0) return notify("竞拍时长必须大于 0", "danger"), false;
    if (![10, 20, 30].includes(autoExtend)) return notify("自动延时只能选择 10 / 20 / 30 秒", "danger"), false;
    if (!form.shipping) return notify("请选择运费设置", "danger"), false;
    if (form.shipping === "不包邮" && (Number.isNaN(shippingFee) || shippingFee <= 0)) return notify("不包邮商品请填写大于 0 的运费", "danger"), false;

    const snapshot = snapshotBackendState();
    const optimisticId = productId ?? nextTempId("product");
    const previousProduct = productId ? backendProductsRef.current.find((item) => item.id === productId) : undefined;
    try {
      mergeBackendProduct(productFromFormSnapshot(optimisticId, form, previousProduct));
      await runPendingAction(productId ? `save-product:${productId}` : "save-product:new", async () => {
        const result = productId ? await updateProduct(productId, productPayload(form)) : await createProduct(productPayload(form));
        if (!productId) removeBackendProduct(optimisticId);
        mergeBackendProduct(result.product);
        await refreshDataNow();
        notify("商品已保存");
      });
      return true;
    } catch (error) {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "保存商品失败", "danger");
      return false;
    }
  }

  function runningAuctionId(productId: string) {
    return auctions.find((auction) => auction.productId === productId && auction.status === "RUNNING")?.id;
  }

  function cancelAuction(id: string) {
    const auctionId = runningAuctionId(id);
    if (!auctionId) return notify("只有正在竞拍的商品可以取消竞拍", "warning");
    requestConfirm({
      title: "取消竞拍",
      message: "取消后当前出价不会生成订单，直播间会同步广播取消原因。",
      tone: "danger",
      confirmText: "确认取消",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`cancel-auction:${auctionId}`, async () => {
            const result = await cancelAuctionById(auctionId);
            mergeBackendAuction(result.auction);
            await refreshDataNow();
            notify("竞拍已取消，直播间已广播", "danger");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "取消竞拍失败", "danger");
        }
      }
    });
  }

  function extendAuction(id: string, seconds: number) {
    const auctionId = runningAuctionId(id);
    if (!auctionId) return notify("只有当前正在拍卖的商品可以延长时间", "warning");
    const snapshot = snapshotBackendState();
    runPendingAction(`extend-auction:${auctionId}`, async () => {
      const result = await extendAuctionById(auctionId, seconds);
      mergeBackendAuction(result.auction);
      await refreshDataNow();
      notify(`已延长 ${seconds} 秒，倒计时已更新`);
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "延长竞拍失败", "danger");
    });
  }

  function finishAuction(id: string) {
    const auctionId = runningAuctionId(id);
    if (!auctionId) return notify("只有正在竞拍的商品可以结束本轮", "warning");
    requestConfirm({
      title: "结束本轮竞拍",
      message: "系统将按当前最高出价生成订单；若暂无出价则本轮不会生成订单。",
      confirmText: "结束本轮",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`finish-auction:${auctionId}`, async () => {
            const result = await endAuctionById(auctionId);
            mergeBackendAuction(result.auction);
            await refreshDataNow();
            notify("本轮竞拍已结束");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "结束竞拍失败", "danger");
        }
      }
    });
  }

  function closeOrder(id: string) {
    requestConfirm({
      title: "关闭订单",
      message: "确认关闭该订单吗？关闭后买家将无法继续支付。",
      tone: "danger",
      confirmText: "关闭订单",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`close-order:${id}`, async () => {
            const result = await closeOrderById(id);
            mergeBackendOrder(result.order);
            await refreshDataNow();
            notify("订单已关闭", "warning");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "关闭订单失败", "danger");
        }
      }
    });
  }

  function shipOrder(id: string, payload: { company: string; trackingNo: string }) {
    const snapshot = snapshotBackendState();
    runPendingAction(`ship-order:${id}`, async () => {
      const result = await shipOrderById(id, payload);
      mergeBackendOrder(result.order);
      await refreshDataNow();
      notify("发货信息已提交，订单状态已更新");
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "订单发货失败", "danger");
    });
  }

  function addProductToLive(productId: string, liveId?: string) {
    const live = liveSessions.find((item) => item.id === liveId) ?? currentLive;
    if (!live) return;
    if (live.status === "已结束" || live.status === "已取消" || live.status === "等待恢复") {
      notify("已结束、已取消或等待恢复的直播不能添加拍品", "warning");
      return;
    }
    const snapshot = snapshotBackendState();
    runPendingAction(`add-live-product:${live.id}:${productId}`, async () => {
      const result = await addProductToLiveSession(live.id, productId);
      mergeBackendLive(result.live);
      await refreshDataNow();
      notify("商品已加入当前直播拍品队列");
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "添加拍品失败", "danger");
    });
  }

  function removeProductFromLive(productId: string, liveId?: string) {
    const live = liveSessions.find((item) => item.id === liveId) ?? currentLive;
    const product = products.find((item) => item.id === productId);
    if (!live) return;
    if (live.status === "已结束" || live.status === "已取消" || live.status === "等待恢复") {
      notify("已结束、已取消或等待恢复的直播不能移除拍品", "warning");
      return;
    }
    if (live.activeAuctionProductId === productId) {
      notify("正在拍卖的商品不能移除", "warning");
      return;
    }

    requestConfirm({
      title: "移除拍品",
      message: `确认从「${live.title}」移除${product ? `「${product.title}」` : "该拍品"}吗？已产生的竞拍和订单记录会保留。`,
      tone: "danger",
      confirmText: "确认移除",
      onConfirm: async () => {
        const snapshot = snapshotBackendState();
        try {
          await runPendingAction(`remove-live-product:${live.id}:${productId}`, async () => {
            const result = await removeProductFromLiveSession(live.id, productId);
            mergeBackendLive(result.live);
            await refreshDataNow();
            notify("拍品已从直播队列移除", "warning");
          });
        } catch (error) {
          restoreBackendState(snapshot);
          notify(error instanceof Error ? error.message : "移除拍品失败", "danger");
        }
      }
    });
  }

  function reorderProductsInLive(liveId: string, productIds: string[]) {
    const live = liveSessions.find((item) => item.id === liveId);
    if (!live) return false;
    if (live.status === "已结束" || live.status === "已取消") {
      notify("已结束或已取消直播不能调整拍品顺序", "warning");
      return false;
    }
    if (productIds.length !== live.productIds.length || new Set(productIds).size !== productIds.length) {
      notify("拍品顺序无效，请刷新后重试", "warning");
      return false;
    }

    const snapshot = snapshotBackendState();
    runPendingAction(`reorder-live-products:${liveId}`, async () => {
      const result = await reorderLiveProducts(liveId, productIds);
      mergeBackendLive(result.live);
      await refreshDataNow();
      notify("拍品顺序已更新");
    }).catch((error) => {
      restoreBackendState(snapshot);
      notify(error instanceof Error ? error.message : "调整拍品顺序失败", "danger");
    });
    return true;
  }

  function shelfProduct() {
    notify("当前已接入数据库，请通过创建直播并添加拍品完成上架", "warning");
  }

  function batchShelf() {
    notify("当前已接入数据库，请在直播编辑页逐个添加拍品", "warning");
  }

  function unshelfProduct(id: string) {
    deleteProduct(id);
  }

  function sendComment(text: string) {
    const value = text.trim();
    if (!value) {
      notify("评论内容不能为空", "warning");
      return false;
    }

    const auctionId = activeAuctionProduct ? runningAuctionId(activeAuctionProduct.id) : null;
    const liveSessionId = activeLive?.id;
    const socket = socketRef.current;
    if (!socket || !liveSessionId) {
      notify("当前没有正在直播的场次，无法发送评论", "warning");
      return false;
    }

    socket.emit("send_chat", { liveSessionId, auctionId: auctionId ?? undefined, content: value }, ((response) => {
      if (!response.ok) {
        notify(response.message ?? "评论发送失败", "danger");
      }
    }) as SocketCallback);
    return true;
  }

  return {
    products,
    orders,
    liveSessions,
    activeLive,
    currentLive,
    activeAuctionProduct,
    currentExplainProduct,
    bidRecords,
    comments,
    checkedPending,
    setCheckedPending,
    notice,
    setNotice,
    modal,
    modalProduct,
    modalOrderId,
    confirmState,
    notify,
    openModal,
    closeModal,
    requestConfirm,
    refreshData,
    closeConfirm,
    runConfirmed,
    pendingAction,
    shelfProduct,
    batchShelf,
    createLive,
    saveLive,
    deleteLive,
    startLive,
    endLive,
    regenerateStreamKey,
    selectProductForLive,
    startAuction,
    explainProduct,
    deleteProduct,
    saveProduct,
    cancelAuction,
    extendAuction,
    finishAuction,
    closeOrder,
    shipOrder,
    addProductToLive,
    removeProductFromLive,
    reorderProductsInLive,
    unshelfProduct,
    sendComment
  };
}
