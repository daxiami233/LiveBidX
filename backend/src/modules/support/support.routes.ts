import { Router } from "express";
import { env } from "../../config/env.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { asyncHandler } from "../../utils/http.js";

const router = Router();

router.post(
  "/chat",
  requireAuth,
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    if (!message) {
      res.status(400).json({ message: "请输入要咨询的问题" });
      return;
    }

    if (!env.supportAgentUrl) {
      res.status(503).json({ message: "客服助手未配置" });
      return;
    }

    const controller = new AbortController();
    req.on("close", () => controller.abort());

    const response = await fetch(`${env.supportAgentUrl.replace(/\/+$/, "")}/chat`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: res.locals.user.id,
        message
      })
    });

    if (!response.ok || !response.body) {
      res.status(response.status === 404 ? 503 : response.status).json({ message: "客服助手暂时不可用" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
      res.end();
    }
  })
);

export default router;
