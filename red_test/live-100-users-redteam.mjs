import { writeFileSync } from "node:fs";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const apiBase = process.env.REDTEAM_API_BASE_URL ?? "http://127.0.0.1:3000/api";
const realtimeBase = process.env.REDTEAM_REALTIME_URL ?? "http://127.0.0.1:3000";
const reportPath = process.env.REDTEAM_REPORT_PATH ?? "/tmp/report-live-100-latest.json";
const markdownPath = process.env.REDTEAM_MARKDOWN_PATH ?? "/tmp/report-live-100-latest.md";
const password = process.env.REDTEAM_PASSWORD ?? "RedTeam123!";
const userCount = Number(process.env.REDTEAM_USER_COUNT ?? 100);
const runId = `live100-${Date.now()}`;

const cases = [];
const findings = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashPassword(rawPassword) {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(rawPassword, salt, 120000, 64, "sha512").toString("hex");
  return { hash, salt };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function redact(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redact);
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    result[key] = lower.includes("password") || lower.includes("token") || lower.includes("secret")
      ? "[REDACTED]"
      : redact(entry);
  }
  return result;
}

function addFinding(title, severity, evidence, recommendation) {
  findings.push({ title, severity, evidence: redact(evidence), recommendation });
}

function recordCase(caseId, name, metrics, passed, notes = []) {
  cases.push({
    caseId,
    name,
    passed,
    metrics: redact(metrics),
    notes
  });
}

async function ensureUser({ email, nickname, role }) {
  const { hash, salt } = hashPassword(password);
  return prisma.user.upsert({
    where: { email },
    create: {
      email,
      nickname,
      role,
      passwordHash: hash,
      passwordSalt: salt
    },
    update: {
      nickname,
      role,
      passwordHash: hash,
      passwordSalt: salt
    },
    select: { id: true, email: true, nickname: true, role: true }
  });
}

async function request(method, path, { token, body, deviceId, expectedStatuses } = {}) {
  const startedAt = Date.now();
  let status = 0;
  let requestId = null;
  let text = "";
  let data = null;
  let error = null;

  try {
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-device-id": deviceId ?? `red-live100-${runId}`,
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    status = response.status;
    requestId = response.headers.get("x-request-id");
    text = await response.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  const passed = expectedStatuses ? expectedStatuses.includes(status) : !error;
  return {
    method,
    path,
    status,
    requestId,
    durationMs: Date.now() - startedAt,
    data,
    error,
    passed
  };
}

async function login(rolePath, email, deviceId) {
  const response = await request("POST", `/auth/login/${rolePath}`, {
    body: { email, password },
    deviceId,
    expectedStatuses: [200]
  });
  if (!response.data?.token) {
    throw new Error(`login failed for ${email}: ${JSON.stringify(response.data)}`);
  }
  return response.data.token;
}

function splitPackets(text) {
  return String(text || "").split("\x1e").filter(Boolean);
}

class PollingSocketClient {
  constructor({ index, token, deviceId }) {
    this.index = index;
    this.token = token;
    this.deviceId = deviceId;
    this.sid = null;
    this.ackId = 0;
    this.events = [];
    this.connected = false;
    this.error = null;
  }

  async postPacket(packet) {
    const response = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(this.sid)}`, {
      method: "POST",
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        "x-device-id": this.deviceId
      },
      body: packet
    });
    if (!response.ok) {
      throw new Error(`socket post failed ${response.status}: ${await response.text()}`);
    }
  }

  async pollOnce() {
    const response = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(this.sid)}&t=${Date.now()}`, {
      headers: { "x-device-id": this.deviceId }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`socket poll failed ${response.status}: ${text}`);
    }
    return splitPackets(text);
  }

  async connect() {
    try {
      const open = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`, {
        headers: { "x-device-id": this.deviceId }
      });
      const text = await open.text();
      if (!open.ok || !text.startsWith("0")) {
        throw new Error(`socket open failed ${open.status}: ${text}`);
      }
      this.sid = JSON.parse(text.slice(1)).sid;
      await this.postPacket(`40${JSON.stringify({ token: this.token, deviceId: this.deviceId })}`);

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const packets = await this.pollOnce();
        for (const packet of packets) {
          if (packet === "2") await this.postPacket("3");
          if (packet.startsWith("40")) {
            this.connected = true;
            return { ok: true };
          }
          if (packet.startsWith("44")) {
            const message = packet.slice(2) ? JSON.parse(packet.slice(2)).message : "socket auth failed";
            throw new Error(message);
          }
        }
      }
      throw new Error("socket connect ack timeout");
    } catch (caught) {
      this.error = caught instanceof Error ? caught.message : String(caught);
      return { ok: false, message: this.error };
    }
  }

  async emitWithAck(event, payload) {
    const id = this.ackId++;
    const startedAt = Date.now();
    try {
      await this.postPacket(`42${id}${JSON.stringify([event, payload])}`);
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const packets = await this.pollOnce();
        for (const packet of packets) {
          if (packet === "2") {
            await this.postPacket("3");
            continue;
          }
          if (packet.startsWith(`43${id}`)) {
            const ack = JSON.parse(packet.slice(String(`43${id}`).length));
            return { ok: true, ack: ack[0], durationMs: Date.now() - startedAt };
          }
          if (packet.startsWith("42")) {
            this.events.push(packet);
          }
        }
      }
      return { ok: false, message: "ack timeout", durationMs: Date.now() - startedAt };
    } catch (caught) {
      return {
        ok: false,
        message: caught instanceof Error ? caught.message : String(caught),
        durationMs: Date.now() - startedAt
      };
    }
  }

  async disconnect() {
    if (!this.sid) return;
    try {
      await this.postPacket("41");
      await this.postPacket("1");
    } catch {
      // Best effort cleanup; server ping timeout will clear stale polling sockets.
    }
  }
}

async function closePreviousRedTeamLiveState(hostId) {
  await prisma.auction.updateMany({
    where: { hostId, status: "RUNNING" },
    data: { status: "CANCELLED", endTime: new Date() }
  });
  await prisma.liveSession.updateMany({
    where: { hostId, status: { in: ["LIVE", "PAUSED"] } },
    data: {
      status: "ENDED",
      endedAt: new Date(),
      activeAuctionProductId: null,
      currentProductId: null,
      onlineCount: 0
    }
  });
  await prisma.liveSession.updateMany({
    where: { hostId, status: "SCHEDULED" },
    data: { status: "CANCELLED", endedAt: new Date(), onlineCount: 0 }
  });
}

async function createProduct(hostToken, { title, capPrice = null, durationSec = 120, autoExtendSec = 15 }) {
  const body = {
    title,
    category: "redteam-live100",
    imageUrl: "https://example.invalid/live100.png",
    description: "red team 100 users auction product",
    startPrice: 100,
    deposit: 0,
    minIncrement: 10,
    durationSec,
    autoExtendSec
  };
  if (capPrice !== null && capPrice !== undefined) {
    body.capPrice = capPrice;
  }

  const response = await request("POST", "/products", {
    token: hostToken,
    body,
    expectedStatuses: [201]
  });
  if (!response.data?.product?.id) throw new Error(`create product failed: ${JSON.stringify(response.data)}`);
  return response.data.product;
}

async function createLive(hostToken, productId) {
  const response = await request("POST", "/lives", {
    token: hostToken,
    body: {
      title: `${runId} 100 users live room`,
      scheduledAt: new Date(Date.now() + 20_000).toISOString(),
      tags: ["redteam", "100-users"],
      productIds: [productId]
    },
    expectedStatuses: [201]
  });
  if (!response.data?.live?.id) throw new Error(`create live failed: ${JSON.stringify(response.data)}`);
  return response.data.live;
}

async function startLive(hostToken, liveId) {
  const response = await request("POST", `/lives/${liveId}/start`, {
    token: hostToken,
    expectedStatuses: [200]
  });
  if (!response.data?.live?.id) throw new Error(`start live failed: ${JSON.stringify(response.data)}`);
}

async function addProductToLive(hostToken, liveId, productId) {
  const response = await request("POST", `/lives/${liveId}/products`, {
    token: hostToken,
    body: { productId },
    expectedStatuses: [201]
  });
  if (![200, 201].includes(response.status)) throw new Error(`add product to live failed: ${JSON.stringify(response.data)}`);
  await prisma.liveSession.update({
    where: { id: liveId },
    data: {
      currentProductId: productId,
      activeAuctionProductId: null
    }
  });
}

async function startAuction(hostToken, productId, liveId, durationSeconds = 120) {
  const response = await request("POST", "/auctions", {
    token: hostToken,
    body: { productId, liveSessionId: liveId, durationSeconds },
    expectedStatuses: [201]
  });
  if (!response.data?.auction?.id) throw new Error(`start auction failed: ${JSON.stringify(response.data)}`);
  return response.data.auction;
}

async function createAuctionScenario(hostToken, liveId, options) {
  const product = await createProduct(hostToken, options);
  await addProductToLive(hostToken, liveId, product.id);
  return startAuction(hostToken, product.id, liveId, options.durationSeconds ?? 120);
}

async function finishAuction(hostToken, auctionId) {
  return request("POST", `/auctions/${auctionId}/end`, {
    token: hostToken,
    expectedStatuses: [200, 404, 409]
  });
}

async function loadAuctionState(auctionId) {
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    include: {
      bids: { orderBy: { createdAt: "asc" } },
      order: true
    }
  });
  const orderCount = await prisma.order.count({ where: { auctionId } });
  return {
    id: auction?.id,
    status: auction?.status,
    currentPrice: auction?.currentPrice,
    highestBidderId: auction?.highestBidderId,
    autoExtendCount: auction?.autoExtendCount,
    bidCount: auction?.bids.length ?? 0,
    bidAmounts: auction?.bids.map((bid) => bid.amount) ?? [],
    bidderIds: auction?.bids.map((bid) => bid.userId) ?? [],
    orderCount,
    order: auction?.order ? {
      id: auction.order.id,
      buyerId: auction.order.buyerId,
      amount: auction.order.amount,
      status: auction.order.status
    } : null
  };
}

function bidSequenceIsStrictlyIncreasing(amounts) {
  return amounts.every((amount, index) => index === 0 || amount > amounts[index - 1]);
}

async function httpBid(user, auctionId, amount) {
  const response = await request("POST", `/auctions/${auctionId}/bids`, {
    token: user.token,
    body: { amount },
    deviceId: user.deviceId,
    expectedStatuses: [201, 400, 409, 429]
  });
  return {
    userId: user.id,
    email: user.email,
    amount,
    status: response.status,
    requestId: response.requestId,
    durationMs: response.durationMs,
    ok: response.status === 201,
    response: response.data
  };
}

async function socketBid(client, auctionId, amount) {
  const response = await client.emitWithAck("place_bid", { auctionId, amount });
  return {
    userIndex: client.index,
    amount,
    ok: Boolean(response.ack?.ok),
    durationMs: response.durationMs,
    response: response.ack ?? response.message
  };
}

async function runHttpBidWave(caseId, name, users, auctionId, amountForUser, expectation) {
  const startedAt = Date.now();
  const results = await Promise.all(users.map((user, index) => httpBid(user, auctionId, amountForUser(user, index))));
  const state = await loadAuctionState(auctionId);
  const durations = results.map((item) => item.durationMs);
  const metrics = {
    requestedUsers: users.length,
    bidSuccess: results.filter((item) => item.ok).length,
    bidFailed: results.filter((item) => !item.ok).length,
    statuses: results.reduce((acc, item) => {
      acc[item.status] = (acc[item.status] ?? 0) + 1;
      return acc;
    }, {}),
    avgLatencyMs: Math.round(durations.reduce((sum, value) => sum + value, 0) / Math.max(1, durations.length)),
    p95LatencyMs: percentile(durations, 95),
    p99LatencyMs: percentile(durations, 99),
    durationMs: Date.now() - startedAt,
    finalState: state,
    sampleRequestIds: results.map((item) => item.requestId).filter(Boolean).slice(0, 10)
  };
  const passed = expectation(metrics, results, state);
  recordCase(caseId, name, metrics, passed);
  return { results, state, metrics, passed };
}

async function main() {
  const host = await ensureUser({
    email: "red-live100-host@test.local",
    nickname: "Red Live100 Host",
    role: "HOST"
  });
  await closePreviousRedTeamLiveState(host.id);

  const users = [];
  for (let index = 1; index <= userCount; index += 1) {
    const suffix = String(index).padStart(3, "0");
    const user = await ensureUser({
      email: `red-live100-user-${suffix}@test.local`,
      nickname: `Red Live100 User ${suffix}`,
      role: "CUSTOMER"
    });
    users.push({ ...user, index, deviceId: `red-live100-device-${suffix}` });
  }

  const hostToken = await login("host", host.email, "red-live100-host-device");
  const loginResults = await Promise.all(users.map(async (user) => ({
    ...user,
    token: await login("customer", user.email, user.deviceId)
  })));
  const authedUsers = loginResults;

  const firstProduct = await createProduct(hostToken, { title: `${runId} initial product` });
  const live = await createLive(hostToken, firstProduct.id);
  await startLive(hostToken, live.id);
  let currentAuction = await startAuction(hostToken, firstProduct.id, live.id, 120);

  const clients = authedUsers.map((user) => new PollingSocketClient({ index: user.index, token: user.token, deviceId: user.deviceId }));
  const connectStartedAt = Date.now();
  const connectResults = await Promise.all(clients.map((client) => client.connect()));
  const connectedClients = clients.filter((client) => client.connected);
  const connectMetrics = {
    totalUsers: userCount,
    socketConnected: connectedClients.length,
    socketFailed: connectResults.filter((item) => !item.ok).length,
    durationMs: Date.now() - connectStartedAt,
    sampleErrors: connectResults.filter((item) => !item.ok).slice(0, 5)
  };
  const connectPassed = connectMetrics.socketConnected >= Math.ceil(userCount * 0.98);
  recordCase("L100-01", "100 users establish Socket.IO polling connections", connectMetrics, connectPassed);
  if (!connectPassed) {
    addFinding("100 用户 Socket 连接成功率低于 98%", "high", connectMetrics, "检查 Socket.IO 连接容量、容器资源和鉴权链路。");
  }

  const joinLiveStartedAt = Date.now();
  const joinLiveResults = await Promise.all(connectedClients.map((client) => client.emitWithAck("join_live_session", { liveSessionId: live.id })));
  await sleep(500);
  const liveAfterJoin = await prisma.liveSession.findUnique({ where: { id: live.id }, select: { onlineCount: true } });
  const joinLiveDurations = joinLiveResults.map((item) => item.durationMs);
  const joinLiveMetrics = {
    totalUsers: userCount,
    joinLiveSuccess: joinLiveResults.filter((item) => item.ack?.ok).length,
    joinLiveFailed: joinLiveResults.filter((item) => !item.ack?.ok).length,
    onlineCount: liveAfterJoin?.onlineCount ?? null,
    durationMs: Date.now() - joinLiveStartedAt,
    avgLatencyMs: Math.round(joinLiveDurations.reduce((sum, value) => sum + value, 0) / Math.max(1, joinLiveDurations.length)),
    p95LatencyMs: percentile(joinLiveDurations, 95),
    sampleFailures: joinLiveResults.filter((item) => !item.ack?.ok).slice(0, 5)
  };
  const joinLivePassed = joinLiveMetrics.joinLiveSuccess >= Math.ceil(userCount * 0.98)
    && Math.abs((joinLiveMetrics.onlineCount ?? 0) - joinLiveMetrics.joinLiveSuccess) <= 2;
  recordCase("L100-02", "100 users join the same live room", joinLiveMetrics, joinLivePassed);
  if (!joinLivePassed) {
    addFinding("100 用户进入直播间后在线人数不一致", "high", joinLiveMetrics, "校验 Redis 在线集合、fallback map 和 LiveSession.onlineCount 同步逻辑。");
  }

  const joinAuctionResults = await Promise.all(connectedClients.map((client) => client.emitWithAck("join_auction", { auctionId: currentAuction.id })));
  const joinAuctionDurations = joinAuctionResults.map((item) => item.durationMs);
  const joinAuctionMetrics = {
    totalUsers: userCount,
    joinAuctionSuccess: joinAuctionResults.filter((item) => item.ack?.ok).length,
    joinAuctionFailed: joinAuctionResults.filter((item) => !item.ack?.ok).length,
    avgLatencyMs: Math.round(joinAuctionDurations.reduce((sum, value) => sum + value, 0) / Math.max(1, joinAuctionDurations.length)),
    p95LatencyMs: percentile(joinAuctionDurations, 95),
    sampleFailures: joinAuctionResults.filter((item) => !item.ack?.ok).slice(0, 5)
  };
  const joinAuctionPassed = joinAuctionMetrics.joinAuctionSuccess >= Math.ceil(userCount * 0.98);
  recordCase("L100-03", "100 users join the auction room", joinAuctionMetrics, joinAuctionPassed);
  if (!joinAuctionPassed) {
    addFinding("100 用户进入竞拍房间成功率低于 98%", "high", joinAuctionMetrics, "检查竞拍房间鉴权、Socket 房间加入和 Redis 观众统计。");
  }

  const chatResults = await Promise.all(connectedClients.map((client) => client.emitWithAck("send_chat", {
    liveSessionId: live.id,
    content: `red live100 ${client.index}`
  })));
  const normalChatSuccess = chatResults.filter((item) => item.ack?.ok).length;
  const rapidChatClients = connectedClients.slice(0, 10);
  const rapidChatGroups = await Promise.all(rapidChatClients.map(async (client) => {
    const results = [];
    for (let index = 0; index < 10; index += 1) {
      results.push(await client.emitWithAck("send_chat", {
        liveSessionId: live.id,
        content: `rapid ${client.index}-${index}`
      }));
    }
    return results;
  }));
  const rapidChatResults = rapidChatGroups.flat();
  const chatMetrics = {
    normalChatAttempts: connectedClients.length,
    normalChatSuccess,
    normalChatFailed: chatResults.length - normalChatSuccess,
    rapidChatAttempts: rapidChatResults.length,
    rapidChatSuccess: rapidChatResults.filter((item) => item.ack?.ok).length,
    rapidChatLimited: rapidChatResults.filter((item) => item.ack && item.ack.ok === false).length,
    sampleRapidFailures: rapidChatResults.filter((item) => item.ack && item.ack.ok === false).slice(0, 5).map((item) => item.ack)
  };
  const chatPassed = normalChatSuccess >= Math.ceil(connectedClients.length * 0.95) && chatMetrics.rapidChatLimited > 0;
  recordCase("L100-04", "100 normal chats and rapid chat rate limit", chatMetrics, chatPassed);
  if (!chatPassed) {
    addFinding("弹幕普通发送成功率或高频限流结果异常", "medium", chatMetrics, "普通弹幕应稳定广播，高频弹幕应触发限流且不影响其他用户。");
  }

  await sleep(1700);
  const sameAmountRun = await runHttpBidWave(
    "L100-05",
    "100 users bid the same amount concurrently over HTTP",
    authedUsers,
    currentAuction.id,
    () => 110,
    (metrics, _results, state) => state.bidCount === 1 && state.currentPrice === 110 && metrics.bidSuccess === 1
  );
  if (!sameAmountRun.passed) {
    addFinding("100 人同价并发出价结果不符合唯一成功预期", "high", sameAmountRun.metrics, "同一当前价下相同金额并发应只写入一条成功 Bid，其他请求应失败。");
  }
  await finishAuction(hostToken, currentAuction.id);
  await sleep(1700);

  currentAuction = await createAuctionScenario(hostToken, live.id, { title: `${runId} stepped bid product` });
  const steppedRun = await runHttpBidWave(
    "L100-06",
    "100 users bid stepped amounts concurrently over HTTP",
    authedUsers,
    currentAuction.id,
    (_user, index) => 110 + index * 10,
    (metrics, _results, state) => {
      const maxBid = Math.max(0, ...state.bidAmounts);
      return state.bidCount >= 1
        && state.currentPrice === maxBid
        && state.highestBidderId === state.bidderIds[state.bidderIds.length - 1]
        && bidSequenceIsStrictlyIncreasing(state.bidAmounts);
    }
  );
  if (!steppedRun.passed) {
    addFinding("100 人阶梯并发出价最终状态异常", "high", steppedRun.metrics, "并发成功 Bid 应按成交顺序严格递增，最终价和最高出价人必须对应最后一条成功 Bid。");
  }
  await finishAuction(hostToken, currentAuction.id);
  await sleep(1700);

  currentAuction = await createAuctionScenario(hostToken, live.id, { title: `${runId} mixed bid product` });
  const httpUsers = authedUsers.slice(0, 50);
  const socketClients = connectedClients.slice(50, 100);
  const mixedStartedAt = Date.now();
  const mixedHttp = httpUsers.map((user, index) => httpBid(user, currentAuction.id, 110 + index * 10));
  const mixedSocket = socketClients.map((client, index) => socketBid(client, currentAuction.id, 610 + index * 10));
  const mixedResults = await Promise.all([...mixedHttp, ...mixedSocket]);
  const mixedState = await loadAuctionState(currentAuction.id);
  const mixedDurations = mixedResults.map((item) => item.durationMs ?? 0);
  const mixedMetrics = {
    totalUsers: 100,
    httpAttempts: mixedHttp.length,
    socketAttempts: mixedSocket.length,
    bidSuccess: mixedResults.filter((item) => item.ok).length,
    bidFailed: mixedResults.filter((item) => !item.ok).length,
    avgLatencyMs: Math.round(mixedDurations.reduce((sum, value) => sum + value, 0) / Math.max(1, mixedDurations.length)),
    p95LatencyMs: percentile(mixedDurations, 95),
    p99LatencyMs: percentile(mixedDurations, 99),
    durationMs: Date.now() - mixedStartedAt,
    finalState: mixedState
  };
  const mixedPassed = mixedState.bidCount >= 1
    && mixedState.currentPrice === Math.max(...mixedState.bidAmounts)
    && mixedState.highestBidderId === mixedState.bidderIds[mixedState.bidderIds.length - 1]
    && bidSequenceIsStrictlyIncreasing(mixedState.bidAmounts);
  recordCase("L100-07", "50 HTTP and 50 Socket.IO users bid concurrently", mixedMetrics, mixedPassed);
  if (!mixedPassed) {
    addFinding("HTTP 与 Socket 混合并发出价最终状态异常", "high", mixedMetrics, "HTTP 和 Socket 出价入口必须共用同一锁和校验，并保持最终 DB 状态一致。");
  }
  await finishAuction(hostToken, currentAuction.id);
  await sleep(1700);

  currentAuction = await createAuctionScenario(hostToken, live.id, { title: `${runId} cap bid product`, capPrice: 300 });
  const capRun = await runHttpBidWave(
    "L100-08",
    "100 users bid concurrently with cap price 300",
    authedUsers,
    currentAuction.id,
    (_user, index) => index < 10 ? 110 + index * 10 : 300 + index * 10,
    (_metrics, _results, state) => state.status === "ENDED"
      && state.currentPrice === 300
      && state.orderCount === 1
      && state.order?.amount === 300
      && state.order?.buyerId === state.highestBidderId
  );
  if (!capRun.passed) {
    addFinding("封顶价并发成交状态异常", "high", capRun.metrics, "触达封顶价后应立即结束竞拍，只生成一个订单，订单金额和买家必须与最终成交一致。");
  }
  await sleep(1700);

  currentAuction = await createAuctionScenario(hostToken, live.id, { title: `${runId} hammer race product` });
  await httpBid(authedUsers[0], currentAuction.id, 110);
  await sleep(1700);
  const beforeHammerState = await loadAuctionState(currentAuction.id);
  const hammerStartedAt = Date.now();
  const hammerRequest = finishAuction(hostToken, currentAuction.id);
  const hammerBids = authedUsers.slice(1, 21).map((user, index) => httpBid(user, currentAuction.id, 120 + index * 10));
  const hammerResults = await Promise.all([hammerRequest, ...hammerBids]);
  const hammerState = await loadAuctionState(currentAuction.id);
  const hammerMetrics = {
    preHammerState: beforeHammerState,
    hammerStatus: hammerResults[0].status,
    concurrentBidAttempts: hammerBids.length,
    concurrentBidSuccess: hammerResults.slice(1).filter((item) => item.ok).length,
    concurrentBidFailed: hammerResults.slice(1).filter((item) => !item.ok).length,
    durationMs: Date.now() - hammerStartedAt,
    finalState: hammerState
  };
  const hammerPassed = hammerState.status === "ENDED"
    && hammerState.orderCount <= 1
    && hammerState.currentPrice === Math.max(...hammerState.bidAmounts)
    && hammerState.order?.amount === hammerState.currentPrice
    && hammerState.order?.buyerId === hammerState.highestBidderId;
  recordCase("L100-09", "manual hammer races with 20 concurrent bids", hammerMetrics, hammerPassed);
  if (!hammerPassed) {
    addFinding("手动落锤与并发出价竞态导致最终状态异常", "high", hammerMetrics, "落锤和出价并发时应保证只存在一个最终成交状态，不能重复订单或价格回退。");
  }

  const endLiveResponse = await request("POST", `/lives/${live.id}/end`, {
    token: hostToken,
    expectedStatuses: [200, 404, 409]
  });
  const finalLive = await prisma.liveSession.findUnique({ where: { id: live.id }, select: { status: true, onlineCount: true } });
  recordCase("L100-10", "end live after 100-user scenario", {
    status: endLiveResponse.status,
    requestId: endLiveResponse.requestId,
    live: finalLive
  }, [200, 404, 409].includes(endLiveResponse.status));

  await Promise.allSettled(clients.map((client) => client.disconnect()));
  await sleep(500);

  const report = {
    id: runId,
    generatedAt: new Date().toISOString(),
    scope: {
      apiBase,
      realtimeBase,
      userCount,
      destructiveActions: false,
      target: "single live room with 100 customer accounts"
    },
    seededAccounts: {
      host: { id: host.id, email: host.email },
      users: authedUsers.map((user) => ({ id: user.id, email: user.email, index: user.index }))
    },
    resources: {
      liveId: live.id
    },
    summary: {
      totalCases: cases.length,
      passedCases: cases.filter((item) => item.passed).length,
      failedCases: cases.filter((item) => !item.passed).length,
      findings: findings.length,
      severityCounts: findings.reduce((acc, finding) => {
        acc[finding.severity] = (acc[finding.severity] ?? 0) + 1;
        return acc;
      }, {})
    },
    findings,
    cases
  };

  const markdown = [
    `# LiveBidX 100 用户直播间红队测试报告`,
    ``,
    `- Run ID: ${report.id}`,
    `- Generated: ${report.generatedAt}`,
    `- Live ID: ${live.id}`,
    `- Users: ${userCount}`,
    `- Cases: ${report.summary.passedCases}/${report.summary.totalCases} passed`,
    `- Findings: ${report.summary.findings}`,
    ``,
    `## Findings`,
    findings.length ? findings.map((finding, index) => `${index + 1}. **${finding.severity}** ${finding.title}\n   - 建议：${finding.recommendation}`).join("\n") : `无`,
    ``,
    `## Cases`,
    cases.map((item) => `- ${item.passed ? "PASS" : "FAIL"} ${item.caseId} ${item.name}`).join("\n")
  ].join("\n");

  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  writeFileSync(markdownPath, markdown);
  console.log(JSON.stringify({ reportPath, markdownPath, summary: report.summary }, null, 2));
}

main()
  .catch((error) => {
    const report = {
      id: runId,
      generatedAt: new Date().toISOString(),
      fatal: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      cases,
      findings
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ reportPath, fatal: report.fatal }, null, 2));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
