import "dotenv/config";

const nodeEnv = process.env.NODE_ENV ?? "development";
const authSecret = process.env.AUTH_SECRET ?? (nodeEnv === "production" ? undefined : "livebidx-dev-secret");
const trimTrailingSlash = (value: string) => value.replace(/\/+$/, "");

if (!authSecret) {
  throw new Error("生产环境必须配置 AUTH_SECRET");
}

if (nodeEnv === "production" && authSecret === "livebidx-dev-secret") {
  throw new Error("生产环境不能使用开发默认 AUTH_SECRET");
}

if (nodeEnv === "production" && authSecret.length < 32) {
  throw new Error("生产环境 AUTH_SECRET 至少需要 32 个字符");
}

if (nodeEnv === "production" && !process.env.STREAM_HOOK_SECRET) {
  throw new Error("生产环境必须配置 STREAM_HOOK_SECRET");
}

export const env = {
  port: Number(process.env.PORT ?? 3000),
  merchantOrigin: process.env.MERCHANT_ORIGIN ?? process.env.FRONTEND_ORIGIN ?? "http://localhost:5173",
  mobileOrigin: process.env.MOBILE_ORIGIN ?? "http://localhost:5174",
  authSecret,
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  nodeEnv,
  logDir: process.env.LOG_DIR ?? "logs",
  logLevel: process.env.LOG_LEVEL ?? (nodeEnv === "production" ? "info" : "debug"),
  slowQueryMs: Number(process.env.SLOW_QUERY_MS ?? 200),
  authCacheTtlSeconds: Number(process.env.AUTH_CACHE_TTL_SECONDS ?? 30),
  supportAgentUrl: process.env.SUPPORT_AGENT_URL ?? "",
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? "",
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "deepseek-v4-flash",
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 30_000)
  },
  stream: {
    rtmpBaseUrl: trimTrailingSlash(process.env.STREAM_RTMP_BASE_URL ?? "rtmp://localhost/live"),
    hlsBaseUrl: trimTrailingSlash(process.env.STREAM_HLS_BASE_URL ?? "http://localhost/live"),
    hookSecret: process.env.STREAM_HOOK_SECRET ?? ""
  },
  smtp: {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    username: process.env.SMTP_USERNAME,
    password: process.env.SMTP_PASSWORD,
    from: process.env.SMTP_FROM,
    ssl: process.env.SMTP_SSL === "true"
  }
};
