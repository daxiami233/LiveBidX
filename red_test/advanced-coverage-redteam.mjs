import { existsSync, writeFileSync } from "node:fs";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const requireFromBackend = createRequire(new URL("../backend/package.json", import.meta.url));
requireFromBackend("dotenv").config({ path: new URL("../.env", import.meta.url).pathname });
const { PrismaClient } = requireFromBackend("@prisma/client");

const prisma = new PrismaClient();
const apiBase = process.env.REDTEAM_API_BASE_URL ?? "http://127.0.0.1/api";
const reportPath = process.env.REDTEAM_REPORT_PATH ?? "red/report-advanced-latest.json";
const markdownPath = process.env.REDTEAM_MARKDOWN_PATH ?? "red/report-advanced-latest.md";
const password = process.env.REDTEAM_PASSWORD ?? "RedTeam123!";
const runId = `adv-${Date.now()}`;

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

function redact(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redact);

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    result[key] = lower.includes("password")
      || lower.includes("token")
      || lower.includes("secret")
      || lower.includes("authorization")
      || lower.includes("cookie")
      || lower.includes("code")
      ? "[REDACTED]"
      : redact(entry);
  }
  return result;
}

function addFinding(title, severity, evidence, recommendation) {
  findings.push({ title, severity, evidence: redact(evidence), recommendation });
}

function recordCase(id, name, passed, metrics = {}, notes = []) {
  cases.push({ id, name, passed, metrics: redact(metrics), notes });
}

async function ensureUser({ email, nickname, role }) {
  const { hash, salt } = hashPassword(password);
  return prisma.user.upsert({
    where: { email },
    create: { email, nickname, role, passwordHash: hash, passwordSalt: salt },
    update: { nickname, role, passwordHash: hash, passwordSalt: salt },
    select: { id: true, email: true, nickname: true, role: true }
  });
}

async function request(method, path, { token, body, headers = {}, rawBody, contentType = "application/json", expectedStatuses } = {}) {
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
        "content-type": contentType,
        "x-device-id": `red-advanced-${runId}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body)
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

  return {
    method,
    path,
    status,
    requestId,
    durationMs: Date.now() - startedAt,
    data,
    text,
    error,
    passed: expectedStatuses ? expectedStatuses.includes(status) : !error
  };
}

async function login(rolePath, email) {
  const response = await request("POST", `/auth/login/${rolePath}`, {
    body: { email, password },
    expectedStatuses: [200]
  });
  if (!response.data?.token) throw new Error(`login failed for ${email}: ${JSON.stringify(response.data)}`);
  return response.data.token;
}

async function closePreviousState(hostIds) {
  await prisma.auction.updateMany({
    where: { hostId: { in: hostIds }, status: "RUNNING" },
    data: { status: "CANCELLED", endTime: new Date() }
  });
  await prisma.liveSession.updateMany({
    where: { hostId: { in: hostIds }, status: { in: ["LIVE", "PAUSED"] } },
    data: { status: "ENDED", endedAt: new Date(), activeAuctionProductId: null, currentProductId: null, onlineCount: 0 }
  });
  await prisma.liveSession.updateMany({
    where: { hostId: { in: hostIds }, status: "SCHEDULED" },
    data: { status: "CANCELLED", endedAt: new Date(), onlineCount: 0 }
  });
}

async function createProduct(hostToken, title, overrides = {}) {
  const response = await request("POST", "/products", {
    token: hostToken,
    body: {
      title,
      category: "red-advanced",
      imageUrl: "https://example.invalid/advanced.png",
      description: "advanced red-team product",
      startPrice: 100,
      deposit: 0,
      minIncrement: 10,
      capPrice: 1000,
      durationSec: 120,
      autoExtendSec: 15,
      ...overrides
    },
    expectedStatuses: [201]
  });
  if (!response.data?.product?.id) throw new Error(`create product failed: ${JSON.stringify(response.data)}`);
  return response.data.product;
}

async function createLive(hostToken, productId, title = `${runId} live`) {
  const response = await request("POST", "/lives", {
    token: hostToken,
    body: {
      title,
      scheduledAt: new Date(Date.now() + 30_000).toISOString(),
      tags: ["red", "advanced"],
      productIds: [productId]
    },
    expectedStatuses: [201]
  });
  if (!response.data?.live?.id) throw new Error(`create live failed: ${JSON.stringify(response.data)}`);
  return response.data.live;
}

async function startLive(hostToken, liveId) {
  const response = await request("POST", `/lives/${liveId}/start`, { token: hostToken, expectedStatuses: [200] });
  if (!response.data?.live?.id) throw new Error(`start live failed: ${JSON.stringify(response.data)}`);
  return response.data.live;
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

async function createWonOrder(hostToken, customerToken, liveId, label) {
  const product = await createProduct(hostToken, `${runId} ${label}`);
  await request("POST", `/lives/${liveId}/products`, { token: hostToken, body: { productId: product.id }, expectedStatuses: [201] });
  await prisma.liveSession.update({ where: { id: liveId }, data: { currentProductId: product.id, activeAuctionProductId: null } });
  const auction = await startAuction(hostToken, product.id, liveId);
  await sleep(1_600);
  const bid = await request("POST", `/auctions/${auction.id}/bids`, {
    token: customerToken,
    body: { amount: 110 },
    expectedStatuses: [201]
  });
  if (bid.status !== 201) throw new Error(`bid failed for ${auction.id}: ${JSON.stringify(bid.data)}`);
  await request("POST", `/auctions/${auction.id}/end`, { token: hostToken, expectedStatuses: [200] });
  const order = await prisma.order.findUnique({ where: { auctionId: auction.id } });
  if (!order) throw new Error(`order not created for ${auction.id}`);
  return { product, auction, order };
}

async function runPermissionMatrix(tokens, resources) {
  const probes = [
    { name: "unauth products/my", method: "GET", path: "/products/my", token: null, expected: [401] },
    { name: "unauth orders/my", method: "GET", path: "/orders/my", token: null, expected: [401] },
    { name: "unauth mobile live rooms", method: "GET", path: "/mobile/live-rooms", token: null, expected: [401] },
    { name: "customer cannot list host products", method: "GET", path: "/products/my", token: tokens.customerA, expected: [403] },
    { name: "customer cannot create product", method: "POST", path: "/products", token: tokens.customerA, body: {}, expected: [403] },
    { name: "customer cannot create auction", method: "POST", path: "/auctions", token: tokens.customerA, body: {}, expected: [403] },
    { name: "customer cannot list host orders", method: "GET", path: "/orders/host", token: tokens.customerA, expected: [403] },
    { name: "host cannot list customer mobile orders", method: "GET", path: "/mobile/orders", token: tokens.hostA, expected: [403] },
    { name: "host cannot bid", method: "POST", path: `/auctions/${resources.auctionId}/bids`, token: tokens.hostA, body: { amount: 120 }, expected: [403] },
    { name: "other host cannot read product", method: "GET", path: `/products/${resources.productId}`, token: tokens.hostB, expected: [403, 404] },
    { name: "other host cannot patch product", method: "PATCH", path: `/products/${resources.productId}`, token: tokens.hostB, body: { title: "stolen" }, expected: [403, 404] },
    { name: "other host cannot read live", method: "GET", path: `/lives/${resources.liveId}`, token: tokens.hostB, expected: [403, 404] },
    { name: "other host cannot end auction", method: "POST", path: `/auctions/${resources.auctionId}/end`, token: tokens.hostB, expected: [403, 404] },
    { name: "other host cannot read order", method: "GET", path: `/orders/${resources.orderId}`, token: tokens.hostB, expected: [403, 404] },
    { name: "other customer cannot read order", method: "GET", path: `/orders/${resources.orderId}`, token: tokens.customerB, expected: [403, 404] },
    { name: "other customer cannot read mobile order", method: "GET", path: `/mobile/orders/${resources.orderId}`, token: tokens.customerB, expected: [403, 404] }
  ];

  const results = [];
  for (const probe of probes) {
    const result = await request(probe.method, probe.path, {
      token: probe.token,
      body: probe.body,
      expectedStatuses: probe.expected
    });
    results.push({ ...probe, status: result.status, requestId: result.requestId, response: result.data, passed: probe.expected.includes(result.status) });
  }

  const passed = results.every((item) => item.passed);
  recordCase("ADV-01", "endpoint role and tenant permission matrix", passed, {
    total: results.length,
    passed: results.filter((item) => item.passed).length,
    failed: results.filter((item) => !item.passed)
  });
  if (!passed) {
    addFinding("接口权限矩阵存在未按预期拒绝的请求", "high", { failed: results.filter((item) => !item.passed) }, "补齐 requireAuth/requireRole 和租户归属过滤，并为每个接口保留矩阵测试。");
  }
}

async function runInputAndLoggingTests(tokens, auctionId) {
  const malformedRequestId = `red-malformed-${runId}`;
  const malformed = await request("POST", "/products", {
    token: tokens.hostA,
    rawBody: "{",
    headers: { "x-request-id": malformedRequestId },
    expectedStatuses: [400]
  });

  const overflowProduct = await request("POST", "/products", {
    token: tokens.hostA,
    body: {
      title: `${runId} overflow`,
      category: "red-advanced",
      imageUrl: "https://example.invalid/overflow.png",
      startPrice: 9_999_999_999,
      deposit: 0,
      minIncrement: 10,
      durationSec: 120,
      autoExtendSec: 15
    },
    expectedStatuses: [400]
  });

  const overflowBid = await request("POST", `/auctions/${auctionId}/bids`, {
    token: tokens.customerB,
    body: { amount: 9_999_999_999 },
    expectedStatuses: [400]
  });

  const customRequestId = `red-log-${runId}`;
  const loginProbe = await request("POST", "/auth/login/customer", {
    body: { email: `missing-${runId}@test.local`, password: `Secret-${runId}` },
    headers: { "x-request-id": customRequestId },
    expectedStatuses: [401, 429]
  });

  const passed = malformed.status === 400
    && malformed.requestId === malformedRequestId
    && overflowProduct.status === 400
    && overflowBid.status === 400
    && loginProbe.requestId === customRequestId;

  recordCase("ADV-02", "malformed input, numeric overflow and request id logging probes", passed, {
    malformed: { status: malformed.status, requestId: malformed.requestId, response: malformed.data },
    overflowProduct: { status: overflowProduct.status, requestId: overflowProduct.requestId, response: overflowProduct.data },
    overflowBid: { status: overflowBid.status, requestId: overflowBid.requestId, response: overflowBid.data },
    loginProbe: { status: loginProbe.status, requestId: loginProbe.requestId, response: loginProbe.data },
    logRequestId: customRequestId
  });

  if (overflowProduct.status !== 400 || overflowBid.status !== 400) {
    addFinding("金额整型边界未被业务层稳定拦截", "medium", {
      overflowProduct: { status: overflowProduct.status, response: overflowProduct.data },
      overflowBid: { status: overflowBid.status, response: overflowBid.data }
    }, "在进入 Prisma 前限制价格、保证金、加价幅度和出价金额为安全整数范围内的正整数。");
  }

  if (malformed.requestId !== malformedRequestId || loginProbe.requestId !== customRequestId) {
    addFinding("错误请求未稳定回传 requestId", "medium", {
      malformed: { status: malformed.status, requestId: malformed.requestId },
      loginProbe: { status: loginProbe.status, requestId: loginProbe.requestId }
    }, "确保 requestLogger 在 body parser 和错误处理中间件之前执行，并对所有响应设置 x-request-id。");
  }
}

async function runOrderRaceTests(tokens, liveId, customerId) {
  await request("POST", "/mobile/addresses", {
    token: tokens.customerA,
    body: { name: "Red Advanced", phone: "13800000000", detail: "advanced test address" },
    expectedStatuses: [201]
  });

  const payCancel = await createWonOrder(tokens.hostA, tokens.customerA, liveId, "pay-cancel-race");
  const [payResult, cancelResult] = await Promise.all([
    request("POST", `/orders/${payCancel.order.id}/pay`, { token: tokens.customerA, expectedStatuses: [200, 409] }),
    request("POST", `/orders/${payCancel.order.id}/cancel`, { token: tokens.customerA, expectedStatuses: [200, 409] })
  ]);
  const payCancelFinal = await prisma.order.findUnique({ where: { id: payCancel.order.id } });

  const closePay = await createWonOrder(tokens.hostA, tokens.customerA, liveId, "close-pay-race");
  const [closeResult, payAfterCloseResult] = await Promise.all([
    request("POST", `/orders/${closePay.order.id}/close`, { token: tokens.hostA, expectedStatuses: [200, 409] }),
    request("POST", `/orders/${closePay.order.id}/pay`, { token: tokens.customerA, expectedStatuses: [200, 409] })
  ]);
  const closePayFinal = await prisma.order.findUnique({ where: { id: closePay.order.id } });

  const doublePay = await createWonOrder(tokens.hostA, tokens.customerA, liveId, "double-pay");
  const doublePayResults = await Promise.all(Array.from({ length: 5 }, () =>
    request("POST", `/orders/${doublePay.order.id}/pay`, { token: tokens.customerA, expectedStatuses: [200] })
  ));
  const doublePayFinal = await prisma.order.findUnique({ where: { id: doublePay.order.id } });

  const paySucceeded = payResult.status === 200;
  const cancelSucceeded = cancelResult.status === 200;
  const closeSucceeded = closeResult.status === 200;
  const payAfterCloseSucceeded = payAfterCloseResult.status === 200;

  const passed = !(paySucceeded && cancelSucceeded)
    && !(closeSucceeded && payAfterCloseSucceeded)
    && doublePayResults.every((item) => item.status === 200)
    && doublePayFinal?.status === "PAID"
    && [customerId, null].includes(doublePayFinal?.buyerId ?? null);

  recordCase("ADV-03", "order payment/cancel/close concurrency races", passed, {
    payCancel: {
      pay: { status: payResult.status, requestId: payResult.requestId, response: payResult.data },
      cancel: { status: cancelResult.status, requestId: cancelResult.requestId, response: cancelResult.data },
      finalStatus: payCancelFinal?.status
    },
    closePay: {
      close: { status: closeResult.status, requestId: closeResult.requestId, response: closeResult.data },
      pay: { status: payAfterCloseResult.status, requestId: payAfterCloseResult.requestId, response: payAfterCloseResult.data },
      finalStatus: closePayFinal?.status
    },
    doublePay: {
      statuses: doublePayResults.map((item) => item.status),
      finalStatus: doublePayFinal?.status
    }
  });

  if (paySucceeded && cancelSucceeded) {
    addFinding("同一订单并发支付和取消均返回成功", "high", {
      orderId: payCancel.order.id,
      pay: { status: payResult.status, requestId: payResult.requestId },
      cancel: { status: cancelResult.status, requestId: cancelResult.requestId },
      finalStatus: payCancelFinal?.status
    }, "订单状态变更应使用条件更新或事务锁，保证 PENDING_PAYMENT 只能被支付或取消其中一个操作消费。");
  }

  if (closeSucceeded && payAfterCloseSucceeded) {
    addFinding("同一订单并发主播关闭和用户支付均返回成功", "high", {
      orderId: closePay.order.id,
      close: { status: closeResult.status, requestId: closeResult.requestId },
      pay: { status: payAfterCloseResult.status, requestId: payAfterCloseResult.requestId },
      finalStatus: closePayFinal?.status
    }, "主播关闭和用户支付必须竞争同一个待支付状态条件，失败方返回 409。");
  }
}

async function main() {
  const accounts = {
    hostA: await ensureUser({ email: `${runId}-host-a@test.local`, nickname: "Advanced Host A", role: "HOST" }),
    hostB: await ensureUser({ email: `${runId}-host-b@test.local`, nickname: "Advanced Host B", role: "HOST" }),
    customerA: await ensureUser({ email: `${runId}-customer-a@test.local`, nickname: "Advanced Customer A", role: "CUSTOMER" }),
    customerB: await ensureUser({ email: `${runId}-customer-b@test.local`, nickname: "Advanced Customer B", role: "CUSTOMER" })
  };
  await closePreviousState([accounts.hostA.id, accounts.hostB.id]);

  const tokens = {
    hostA: await login("host", accounts.hostA.email),
    hostB: await login("host", accounts.hostB.email),
    customerA: await login("customer", accounts.customerA.email),
    customerB: await login("customer", accounts.customerB.email)
  };

  const product = await createProduct(tokens.hostA, `${runId} primary product`);
  const live = await createLive(tokens.hostA, product.id);
  await startLive(tokens.hostA, live.id);
  const auction = await startAuction(tokens.hostA, product.id, live.id);
  await request("POST", `/auctions/${auction.id}/bids`, { token: tokens.customerA, body: { amount: 110 }, expectedStatuses: [201] });
  await request("POST", `/auctions/${auction.id}/end`, { token: tokens.hostA, expectedStatuses: [200] });
  const order = await prisma.order.findUnique({ where: { auctionId: auction.id } });
  if (!order) throw new Error("primary order not created");

  await runPermissionMatrix(tokens, {
    productId: product.id,
    liveId: live.id,
    auctionId: auction.id,
    orderId: order.id
  });

  const activeProduct = await createProduct(tokens.hostA, `${runId} input active product`);
  await request("POST", `/lives/${live.id}/products`, { token: tokens.hostA, body: { productId: activeProduct.id }, expectedStatuses: [201] });
  await prisma.liveSession.update({ where: { id: live.id }, data: { currentProductId: activeProduct.id, activeAuctionProductId: null } });
  const activeAuction = await startAuction(tokens.hostA, activeProduct.id, live.id);
  await runInputAndLoggingTests(tokens, activeAuction.id);
  await request("POST", `/auctions/${activeAuction.id}/cancel`, { token: tokens.hostA, expectedStatuses: [200, 409] });

  await runOrderRaceTests(tokens, live.id, accounts.customerA.id);

  const failedCases = cases.filter((item) => !item.passed);
  const report = {
    id: runId,
    generatedAt: new Date().toISOString(),
    scope: {
      apiBase,
      destructiveActions: false,
      notes: "本轮只使用 adv-* 测试账号和测试数据，覆盖权限矩阵、异常输入、日志 requestId 和订单竞态。"
    },
    seededAccounts: Object.fromEntries(Object.entries(accounts).map(([key, user]) => [key, { id: user.id, email: user.email, role: user.role }])),
    createdResources: { primaryProductId: product.id, primaryLiveId: live.id, primaryAuctionId: auction.id, primaryOrderId: order.id },
    summary: {
      totalCases: cases.length,
      passedCases: cases.filter((item) => item.passed).length,
      failedCases: failedCases.length,
      findings: findings.length,
      severityCounts: findings.reduce((acc, finding) => {
        acc[finding.severity] = (acc[finding.severity] ?? 0) + 1;
        return acc;
      }, {})
    },
    findings,
    cases
  };

  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  writeFileSync(markdownPath, [
    `# Advanced Red-Team Report ${runId}`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- API: ${apiBase}`,
    `- Cases: ${report.summary.passedCases}/${report.summary.totalCases} passed`,
    `- Findings: ${report.summary.findings}`,
    "",
    "## Findings",
    findings.length
      ? findings.map((finding) => `- **${finding.severity}** ${finding.title}: ${finding.recommendation}`).join("\n")
      : "- None",
    "",
    "## Cases",
    cases.map((item) => `- ${item.passed ? "PASS" : "FAIL"} ${item.id} ${item.name}`).join("\n")
  ].join("\n"));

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
