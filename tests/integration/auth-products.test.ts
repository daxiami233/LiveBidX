import { createHash, createHmac } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "../../backend/src/config/env.js";
import { app, auth, createAuction, createProduct, createUser, describeDb, prisma, resetDb } from "../helpers/integration.js";

function signedToken(payload: Record<string, unknown>) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", env.authSecret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

async function createVerification(email: string, purpose: "REGISTER" | "RESET_PASSWORD", code: string, expiresAt = new Date(Date.now() + 10 * 60_000)) {
  const normalizedEmail = email.trim().toLowerCase();
  const codeHash = createHash("sha256")
    .update(`${normalizedEmail}:${purpose}:${code}:${env.authSecret}`)
    .digest("hex");

  return prisma.emailVerificationCode.upsert({
    where: { email_purpose: { email: normalizedEmail, purpose } },
    create: { email: normalizedEmail, purpose, codeHash, expiresAt },
    update: { codeHash, expiresAt, createdAt: new Date() }
  });
}

describeDb("auth API", () => {
  beforeEach(resetDb);
  afterAll(() => prisma.$disconnect());

  it("registers CUSTOMER with email code and token works with /me", async () => {
    await createVerification("buyer@test.local", "REGISTER", "123456");

    const register = await request(app)
      .post("/api/auth/register/customer")
      .send({ nickname: "买家", email: "buyer@test.local", password: "password123", code: "123456" })
      .expect(201);

    expect(register.body.user.role).toBe("CUSTOMER");

    const me = await request(app).get("/api/auth/me").set(auth(register.body.token)).expect(200);
    expect(me.body.user.email).toBe("buyer@test.local");
  });

  it("registers HOST from controlled host endpoint", async () => {
    await createVerification("host@test.local", "REGISTER", "123456");

    const response = await request(app)
      .post("/api/auth/register/host")
      .send({ nickname: "商家", email: "host@test.local", password: "password123", code: "123456" })
      .expect(201);

    expect(response.body.user.role).toBe("HOST");
  });

  it("rejects frontend-forged role, missing nickname, short password and duplicate email", async () => {
    await request(app).post("/api/auth/register").send({ nickname: "x", email: "bad-role@test.local", password: "password123", role: "HOST", code: "123456" }).expect(400);
    await request(app).post("/api/auth/register").send({ email: "missing@test.local", password: "password123" }).expect(400);
    await request(app).post("/api/auth/register").send({ nickname: "x", email: "short@test.local", password: "123" }).expect(400);

    await createVerification("dup@test.local", "REGISTER", "123456");
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "dup@test.local", password: "password123", code: "123456" }).expect(201);
    await createVerification("dup@test.local", "REGISTER", "654321");
    const duplicate = await request(app).post("/api/auth/register/host").send({ nickname: "x", email: "dup@test.local", password: "password123", code: "654321" }).expect(409);
    expect(duplicate.body.message).toBe("该邮箱已注册，请直接登录");
  });

  it("logs in and rejects bad login attempts", async () => {
    const customer = await createUser("CUSTOMER", "login@test.local");
    const host = await createUser("HOST", "host-login@test.local");

    const ok = await request(app).post("/api/auth/login").send({ email: "login@test.local", password: "password123" }).expect(200);
    expect(ok.body.token).toBeTruthy();
    await request(app).post("/api/auth/login/customer").send({ email: customer.user.email, password: "password123" }).expect(200);
    const wrongMobile = await request(app).post("/api/auth/login/customer").send({ email: host.user.email, password: "password123" }).expect(403);
    expect(wrongMobile.body.message).toBe("该账号不是用户账号");
    const wrongHost = await request(app).post("/api/auth/login/host").send({ email: customer.user.email, password: "password123" }).expect(403);
    expect(wrongHost.body.message).toBe("该账号不是商家账号");
    await request(app).post("/api/auth/login").send({ email: "missing@test.local", password: "password123" }).expect(404);
    await request(app).post("/api/auth/login").send({ email: "login@test.local", password: "wrong" }).expect(401);
    await request(app).post("/api/auth/login").send({ email: "login@test.local" }).expect(400);
  });

  it("rate limits repeated login failures", async () => {
    await createUser("CUSTOMER", "login-limit@test.local");

    for (let index = 0; index < 5; index += 1) {
      await request(app)
        .post("/api/auth/login/customer")
        .set("x-device-id", "login-limit-device")
        .send({ email: "login-limit@test.local", password: `wrong-${index}` })
        .expect(401);
    }

    await request(app)
      .post("/api/auth/login/customer")
      .set("x-device-id", "login-limit-device")
      .send({ email: "login-limit@test.local", password: "wrong-final" })
      .expect(429);
  });

  it("requires correct, unexpired and single-use register verification code", async () => {
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "no-code@test.local", password: "password123" }).expect(400).expect((res) => {
      expect(res.body.message).toBe("请先获取邮箱验证码");
    });

    await createVerification("wrong-code@test.local", "REGISTER", "123456");
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "wrong-code@test.local", password: "password123", code: "000000" }).expect(400).expect((res) => {
      expect(res.body.message).toBe("验证码不正确");
    });

    await createVerification("expired@test.local", "REGISTER", "123456", new Date(Date.now() - 1000));
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "expired@test.local", password: "password123", code: "123456" }).expect(400).expect((res) => {
      expect(res.body.message).toBe("验证码已过期，请重新获取");
    });

    await createVerification("once@test.local", "REGISTER", "123456");
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "once@test.local", password: "password123", code: "123456" }).expect(201);
    await prisma.user.delete({ where: { email: "once@test.local" } });
    await request(app).post("/api/auth/register/customer").send({ nickname: "x", email: "once@test.local", password: "password123", code: "123456" }).expect(400).expect((res) => {
      expect(res.body.message).toBe("请先获取邮箱验证码");
    });
  });

  it("resets password with reset code and keeps unknown email reset-code request private", async () => {
    await createUser("CUSTOMER", "reset@test.local");
    await request(app).post("/api/auth/verification-code").send({ email: "missing-reset@test.local", purpose: "RESET_PASSWORD" }).expect(200).expect((res) => {
      expect(res.body.message).toBe("如果邮箱已注册，验证码将发送到该邮箱");
    });

    await createVerification("reset@test.local", "RESET_PASSWORD", "123456");
    await request(app).post("/api/auth/reset-password").send({ email: "reset@test.local", code: "123456", password: "newpass123" }).expect(200).expect((res) => {
      expect(res.body.message).toBe("密码已重置，请重新登录");
    });

    await request(app).post("/api/auth/login/customer").send({ email: "reset@test.local", password: "password123" }).expect(401);
    await request(app).post("/api/auth/login/customer").send({ email: "reset@test.local", password: "newpass123" }).expect(200);
    await request(app).post("/api/auth/reset-password").send({ email: "missing-reset@test.local", code: "123456", password: "newpass123" }).expect(400).expect((res) => {
      expect(res.body.message).toBe("账号不存在或验证码无效");
    });
  });

  it("rejects missing, tampered and wrong-role tokens on protected routes", async () => {
    const host = await createUser("HOST");
    const customer = await createUser("CUSTOMER");
    const tampered = `${host.token.slice(0, -1)}x`;
    const expired = signedToken({ userId: customer.user.id, role: "CUSTOMER", exp: Date.now() - 1 });

    await request(app).get("/api/auth/me").expect(401);
    await request(app).get("/api/auth/me").set(auth(tampered)).expect(401);
    await request(app).get("/api/auth/me").set(auth(expired)).expect(401);
    await request(app).post("/api/products").set(auth(customer.token)).send({}).expect(403);
    await request(app).post("/api/auctions").set(auth(customer.token)).send({}).expect(403);
    await request(app).get("/api/mobile/live-rooms").set(auth(host.token)).expect(403);
  });
});

describeDb("product API", () => {
  beforeEach(resetDb);
  afterAll(() => prisma.$disconnect());

  it("lets HOST create draft and reviewing products", async () => {
    const { token } = await createUser("HOST");

    const draft = await request(app).post("/api/products").set(auth(token)).send({
      title: "草稿拍品",
      category: "水果",
      imageUrl: "https://example.com/a.jpg",
      startPrice: 100,
      minIncrement: 20,
      capPrice: 120
    }).expect(201);
    expect(draft.body.product.status).toBe("DRAFT");

    const reviewing = await request(app).post("/api/products").set(auth(token)).send({
      title: "审核拍品",
      category: "水果",
      imageUrl: "https://example.com/b.jpg",
      startPrice: 100,
      minIncrement: 20,
      capPrice: 120,
      mode: "submit"
    }).expect(201);
    expect(reviewing.body.product.status).toBe("REVIEWING");
  });

  it("rejects invalid product payloads and CUSTOMER access", async () => {
    const host = await createUser("HOST");
    const customer = await createUser("CUSTOMER");
    const valid = { title: "拍品", category: "水果", imageUrl: "https://example.com/a.jpg", startPrice: 100, minIncrement: 20, capPrice: 120 };

    await request(app).post("/api/products").set(auth(customer.token)).send(valid).expect(403);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, title: "" }).expect(400);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, startPrice: 0 }).expect(400);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, minIncrement: 0 }).expect(400);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, capPrice: 100 }).expect(400);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, capPrice: 119 }).expect(400);
    await request(app).post("/api/products").set(auth(host.token)).send({ ...valid, capPrice: 120 }).expect(201);
  });

  it("updates products and validates PATCH cap price rules", async () => {
    const { user, token } = await createUser("HOST");
    const product = await createProduct(user.id, { title: "旧标题", startPrice: 100, minIncrement: 20, capPrice: 150 });

    const updated = await request(app)
      .patch(`/api/products/${product.id}`)
      .set(auth(token))
      .send({ title: "新标题", startPrice: 120, minIncrement: 30, capPrice: 180 })
      .expect(200);
    expect(updated.body.product.title).toBe("新标题");
    expect(updated.body.product.startPrice).toBe(120);
    expect(updated.body.product.minIncrement).toBe(30);
    expect(updated.body.product.capPrice).toBe(180);

    await request(app).patch(`/api/products/${product.id}`).set(auth(token)).send({ capPrice: 120 }).expect(400);
    await request(app).patch(`/api/products/${product.id}`).set(auth(token)).send({ capPrice: 149 }).expect(400);
    await request(app).patch(`/api/products/${product.id}`).set(auth(token)).send({ capPrice: 150 }).expect(200);
  });

  it("rejects product PATCH while a related auction is running", async () => {
    const { user, token } = await createUser("HOST");
    const product = await createProduct(user.id);
    await createAuction(user.id, product.id);

    await request(app).patch(`/api/products/${product.id}`).set(auth(token)).send({ title: "不能改" }).expect(409);
  });

  it("hard deletes products without auction history and archives products with history", async () => {
    const { user, token } = await createUser("HOST");
    const plainProduct = await createProduct(user.id);
    await request(app).delete(`/api/products/${plainProduct.id}`).set(auth(token)).expect(200).expect((res) => {
      expect(res.body.mode).toBe("DELETED");
    });

    const historicalProduct = await createProduct(user.id);
    await createAuction(user.id, historicalProduct.id, null, { status: "ENDED" });
    const archived = await request(app).delete(`/api/products/${historicalProduct.id}`).set(auth(token)).expect(200);
    expect(archived.body.mode).toBe("ARCHIVED");
    expect(archived.body.product.status).toBe("ARCHIVED");
  });

  it("rejects deleting products with running auction", async () => {
    const { user, token } = await createUser("HOST");
    const product = await createProduct(user.id);
    await createAuction(user.id, product.id);

    await request(app).delete(`/api/products/${product.id}`).set(auth(token)).expect(409);
  });
});
