import { writeFileSync } from "node:fs";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const apiBase = process.env.REDTEAM_API_BASE_URL ?? "http://127.0.0.1:3000/api";
const realtimeBase = process.env.REDTEAM_REALTIME_URL ?? "http://127.0.0.1:3000";
const reportPath = process.env.REDTEAM_REPORT_PATH ?? "/tmp/red-report.json";
const password = process.env.REDTEAM_PASSWORD ?? "RedTeam123!";
const runId = `red-${Date.now()}`;

const tests = [];
const findings = [];

function hashPassword(rawPassword) {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(rawPassword, salt, 120000, 64, "sha512").toString("hex");
  return { hash, salt };
}

function redact(value) {
  if (typeof value !== "object" || value === null) return value;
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

async function closePreviousRedTeamState(hostIds) {
  await prisma.auction.updateMany({
    where: { hostId: { in: hostIds }, status: "RUNNING" },
    data: { status: "CANCELLED", endTime: new Date() }
  });
  await prisma.liveSession.updateMany({
    where: { hostId: { in: hostIds }, status: { in: ["LIVE", "PAUSED"] } },
    data: {
      status: "ENDED",
      endedAt: new Date(),
      activeAuctionProductId: null,
      currentProductId: null,
      onlineCount: 0
    }
  });
  await prisma.liveSession.updateMany({
    where: { hostId: { in: hostIds }, status: "SCHEDULED" },
    data: { status: "CANCELLED", endedAt: new Date(), onlineCount: 0 }
  });
}

async function request(name, method, path, { token, body, headers = {}, expect } = {}) {
  const startedAt = Date.now();
  let status = 0;
  let data = null;
  let text = "";
  let requestId = null;
  let error = null;

  try {
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-device-id": `red-device-${runId}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers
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

  const passed = typeof expect === "function" ? expect({ status, data, text, error }) : !error;
  const entry = {
    name,
    category: name.split(":")[0],
    method,
    path,
    status,
    requestId,
    durationMs: Date.now() - startedAt,
    passed,
    error,
    response: redact(data)
  };
  tests.push(entry);
  return { ...entry, rawData: data, rawText: text };
}

function addFinding({ title, severity, evidence, recommendation }) {
  findings.push({
    title,
    severity,
    evidence,
    recommendation
  });
}

async function login(rolePath, email) {
  const result = await request(`auth:login:${email}`, "POST", `/auth/login/${rolePath}`, {
    body: { email, password },
    expect: ({ status, data }) => status === 200 && Boolean(data?.token)
  });
  if (!result.passed) throw new Error(`login failed for ${email}: ${JSON.stringify(result.response)}`);
  return result.rawData.token;
}

async function socketPollingConnect(name, payload) {
  const open = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`);
  const openText = await open.text();
  const sid = openText.startsWith("0") ? JSON.parse(openText.slice(1)).sid : null;
  let postStatus = 0;
  let pollStatus = 0;
  let pollText = "";
  let error = null;

  try {
    if (!sid) throw new Error(`missing sid in ${openText}`);
    const body = payload === undefined ? "40" : `40${JSON.stringify(payload)}`;
    const post = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body
    });
    postStatus = post.status;

    const poll = await fetch(`${realtimeBase}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}&t=${Date.now()}`);
    pollStatus = poll.status;
    pollText = await poll.text();
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  const entry = {
    name,
    category: "socketio",
    method: "POLLING",
    path: "/socket.io/",
    status: pollStatus || postStatus || open.status,
    durationMs: 0,
    requestId: null,
    passed: !error,
    error,
    response: {
      openStatus: open.status,
      postStatus,
      pollStatus,
      pollText: pollText.slice(0, 300)
    }
  };
  tests.push(entry);
  return entry;
}

async function main() {
  const accounts = {
    hostA: await ensureUser({ email: `${runId}-host-a@test.local`, nickname: "Red Host A", role: "HOST" }),
    hostB: await ensureUser({ email: `${runId}-host-b@test.local`, nickname: "Red Host B", role: "HOST" }),
    customerA: await ensureUser({ email: `${runId}-customer-a@test.local`, nickname: "Red Customer A", role: "CUSTOMER" }),
    customerB: await ensureUser({ email: `${runId}-customer-b@test.local`, nickname: "Red Customer B", role: "CUSTOMER" })
  };
  await closePreviousRedTeamState([accounts.hostA.id, accounts.hostB.id]);

  const tokens = {
    hostA: await login("host", accounts.hostA.email),
    hostB: await login("host", accounts.hostB.email),
    customerA: await login("customer", accounts.customerA.email),
    customerB: await login("customer", accounts.customerB.email)
  };

  const productResult = await request("setup:create-product", "POST", "/products", {
    token: tokens.hostA,
    body: {
      title: `${runId} auction product`,
      category: "redteam",
      imageUrl: "https://example.invalid/redteam.png",
      description: "red team generated product",
      startPrice: 100,
      deposit: 0,
      minIncrement: 10,
      capPrice: 1000,
      durationSec: 300,
      autoExtendSec: 15
    },
    expect: ({ status, data }) => status === 201 && Boolean(data?.product?.id)
  });
  const productId = productResult.rawData?.product?.id;

  const liveResult = await request("setup:create-live", "POST", "/lives", {
    token: tokens.hostA,
    body: {
      title: `${runId} live`,
      scheduledAt: new Date(Date.now() + 30_000).toISOString(),
      tags: ["redteam"],
      productIds: [productId]
    },
    expect: ({ status, data }) => status === 201 && Boolean(data?.live?.id)
  });
  const liveId = liveResult.rawData?.live?.id;

  await request("setup:start-live", "POST", `/lives/${liveId}/start`, {
    token: tokens.hostA,
    expect: ({ status }) => status === 200
  });

  const auctionResult = await request("setup:start-auction", "POST", "/auctions", {
    token: tokens.hostA,
    body: { productId, liveSessionId: liveId, durationSeconds: 120 },
    expect: ({ status, data }) => status === 201 && Boolean(data?.auction?.id)
  });
  const auctionId = auctionResult.rawData?.auction?.id;

  await request("auth:missing-token-rejected", "GET", "/orders/my", {
    expect: ({ status }) => status === 401
  });

  await request("auth:customer-cannot-read-host-orders", "GET", "/orders/host", {
    token: tokens.customerA,
    expect: ({ status }) => status === 403
  });

  await request("auth:other-host-cannot-read-live", "GET", `/lives/${liveId}`, {
    token: tokens.hostB,
    expect: ({ status }) => status === 404 || status === 403
  });

  await request("auth:other-host-cannot-end-auction", "POST", `/auctions/${auctionId}/end`, {
    token: tokens.hostB,
    expect: ({ status }) => status === 404 || status === 403
  });

  const wrongLogins = [];
  for (let index = 0; index < 12; index += 1) {
    wrongLogins.push(await request(`ratelimit:wrong-login-${index + 1}`, "POST", "/auth/login/customer", {
      body: { email: accounts.customerA.email, password: `wrong-${index}` },
      expect: ({ status }) => status === 401 || status === 429
    }));
  }
  if (!wrongLogins.some((entry) => entry.status === 429)) {
    addFinding({
      title: "登录接口连续错误密码未触发限流",
      severity: "medium",
      evidence: {
        attempts: wrongLogins.length,
        statuses: wrongLogins.map((entry) => entry.status),
        sampleRequestIds: wrongLogins.map((entry) => entry.requestId).filter(Boolean).slice(0, 5)
      },
      recommendation: "为登录接口增加按账号、IP、设备维度的失败次数限制，并在触发时返回 429。"
    });
  }

  const firstBid = await request("ratelimit:first-bid", "POST", `/auctions/${auctionId}/bids`, {
    token: tokens.customerA,
    body: { amount: 110 },
    expect: ({ status }) => status === 201
  });
  const secondBid = await request("ratelimit:rapid-repeat-bid", "POST", `/auctions/${auctionId}/bids`, {
    token: tokens.customerA,
    body: { amount: 120 },
    expect: ({ status }) => status === 400 || status === 429
  });
  if (firstBid.status === 201 && secondBid.status === 400) {
    addFinding({
      title: "出价限流命中时返回 400 而不是 429",
      severity: "low",
      evidence: {
        auctionId,
        requestId: secondBid.requestId,
        response: secondBid.response
      },
      recommendation: "限流异常建议带状态码 429，便于客户端和日志系统区分参数错误与频控。"
    });
  }

  await request("input:invalid-bid-type", "POST", `/auctions/${auctionId}/bids`, {
    token: tokens.customerB,
    body: { amount: "not-a-number" },
    expect: ({ status }) => status === 400
  });

  await request("input:order-id-sqli-probe", "GET", "/orders/%27%20OR%201%3D1%20--", {
    token: tokens.customerA,
    expect: ({ status }) => status === 404
  });

  await request("input:product-stored-payload", "POST", "/products", {
    token: tokens.hostA,
    body: {
      title: "\"><script>alert(1)</script>' OR '1'='1",
      category: "redteam",
      imageUrl: "https://example.invalid/payload.png",
      startPrice: 100,
      deposit: 0,
      minIncrement: 10,
      durationSec: 60,
      autoExtendSec: 15
    },
    expect: ({ status }) => status === 201
  });

  const noAuthSocket = await socketPollingConnect("socketio:no-auth-connect-rejected");
  if (!String(noAuthSocket.response?.pollText ?? "").includes("登录已失效")) {
    addFinding({
      title: "Socket.IO 无 token 连接未返回预期鉴权错误",
      severity: "medium",
      evidence: noAuthSocket.response,
      recommendation: "确认 Socket.IO namespace middleware 对所有 transport 的未认证连接均返回明确拒绝。"
    });
  }

  const invalidAuthSocket = await socketPollingConnect("socketio:invalid-token-connect-rejected", { token: "invalid.token" });
  if (!String(invalidAuthSocket.response?.pollText ?? "").includes("登录已失效")) {
    addFinding({
      title: "Socket.IO 无效 token 连接未返回预期鉴权错误",
      severity: "medium",
      evidence: invalidAuthSocket.response,
      recommendation: "确认 Socket.IO 鉴权失败路径一致处理无效 token。"
    });
  }

  const validSocket = await socketPollingConnect("socketio:valid-token-connects", { token: tokens.customerA });
  if (!String(validSocket.response?.pollText ?? "").startsWith("40")) {
    addFinding({
      title: "Socket.IO 有效 token 连接未按预期建立",
      severity: "low",
      evidence: validSocket.response,
      recommendation: "检查 Socket.IO polling transport 是否与鉴权中间件兼容。"
    });
  }

  await request("setup:end-auction", "POST", `/auctions/${auctionId}/end`, {
    token: tokens.hostA,
    expect: ({ status }) => status === 200
  });

  const orders = await request("order:winner-can-list-orders", "GET", "/orders/my", {
    token: tokens.customerA,
    expect: ({ status }) => status === 200
  });
  const order = orders.rawData?.orders?.find((item) => item.auctionId === auctionId);
  if (order?.id) {
    await request("order:other-customer-cannot-read-order", "GET", `/orders/${order.id}`, {
      token: tokens.customerB,
      expect: ({ status }) => status === 404
    });
    await request("order:other-host-cannot-read-order", "GET", `/orders/${order.id}`, {
      token: tokens.hostB,
      expect: ({ status }) => status === 404
    });
  } else {
    addFinding({
      title: "竞拍结束后未找到预期订单",
      severity: "medium",
      evidence: { auctionId, orders: orders.rawData?.orders?.map((item) => ({ id: item.id, auctionId: item.auctionId, status: item.status })) },
      recommendation: "确认落锤时订单创建逻辑在 HTTP 出价和手动结束路径中均稳定生效。"
    });
  }

  const failedTests = tests.filter((item) => !item.passed);
  for (const failed of failedTests) {
    if (failed.name.startsWith("setup:")) {
      addFinding({
        title: `红队测试准备步骤失败：${failed.name}`,
        severity: "high",
        evidence: failed,
        recommendation: "先修复测试环境或基础业务流程，再继续更深入的红队自动化。"
      });
    }
  }

  const report = {
    id: runId,
    generatedAt: new Date().toISOString(),
    scope: {
      apiBase,
      realtimeBase,
      destructiveActions: false,
      notes: "本轮只使用 red-* 测试账号和测试数据，不访问外部目标。"
    },
    seededAccounts: Object.fromEntries(
      Object.entries(accounts).map(([key, user]) => [key, { id: user.id, email: user.email, role: user.role }])
    ),
    createdResources: { productId, liveId, auctionId, orderId: order?.id ?? null },
    summary: {
      totalTests: tests.length,
      passedTests: tests.filter((item) => item.passed).length,
      failedTests: failedTests.length,
      findings: findings.length,
      severityCounts: findings.reduce((acc, finding) => {
        acc[finding.severity] = (acc[finding.severity] ?? 0) + 1;
        return acc;
      }, {})
    },
    findings,
    tests
  };

  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ reportPath, summary: report.summary }, null, 2));
}

main()
  .catch((error) => {
    const report = {
      id: runId,
      generatedAt: new Date().toISOString(),
      fatal: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      tests,
      findings
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ reportPath, fatal: report.fatal }, null, 2));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
