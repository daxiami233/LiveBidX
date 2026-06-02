import { PrismaClient } from "@prisma/client";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

export const prisma = new PrismaClient({
  log: [
    { emit: "event", level: "query" },
    { emit: "event", level: "error" },
    { emit: "event", level: "warn" }
  ]
});

prisma.$on("query", (event) => {
  if (event.duration < env.slowQueryMs) return;
  logger.warn("slow_prisma_query", {
    durationMs: event.duration,
    target: event.target,
    query: event.query.replace(/\s+/g, " ").slice(0, 500)
  });
});

prisma.$on("warn", (event) => {
  logger.warn("prisma_warning", { message: event.message, target: event.target });
});

prisma.$on("error", (event) => {
  logger.error("prisma_error", { message: event.message, target: event.target });
});
