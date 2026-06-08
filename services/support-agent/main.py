import asyncio
import json
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from agent import build_agent, has_llm_config
from db import get_pool, lifespan
from policies import policy_for
from prompts import SYSTEM_PROMPT


app = FastAPI(title="LiveBidX Support Agent", lifespan=lifespan)


class ChatRequest(BaseModel):
    userId: str = Field(min_length=1)
    message: str = Field(min_length=1, max_length=500)


def sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


async def fallback_answer(user_id: str, message: str) -> str:
    pool = get_pool()
    lowered = message.lower()

    if any(keyword in message for keyword in ["订单", "支付", "物流", "发货"]):
      rows = await pool.fetch(
          """
          SELECT o.id, o.status, o.amount, p.title AS "productTitle"
          FROM "Order" o
          JOIN "Product" p ON p.id = o."productId"
          WHERE o."buyerId" = $1
          ORDER BY o."createdAt" DESC
          LIMIT 5
          """,
          user_id,
      )
      if not rows:
          return "我查了一下，你当前暂无订单记录。拍中商品后会在我的订单里生成待支付订单。"
      lines = ["我查到你最近的订单如下："]
      for row in rows:
          status = {"PENDING_PAYMENT": "待支付", "PAID": "待发货", "SHIPPED": "已发货", "COMPLETED": "已完成", "CANCELLED": "已取消"}.get(row["status"], row["status"])
          lines.append(f"{row['productTitle']}，状态 {status}，金额 {row['amount']} 元，订单号 {row['id']}。")
      return "\n".join(lines)

    if any(keyword in message for keyword in ["竞拍", "出价", "拍中", "拍卖"]):
      rows = await pool.fetch(
          """
          SELECT b.amount, a.status, a."highestBidderId", p.title AS "productTitle"
          FROM "Bid" b
          JOIN "Auction" a ON a.id = b."auctionId"
          JOIN "Product" p ON p.id = a."productId"
          WHERE b."userId" = $1
          ORDER BY b."createdAt" DESC
          LIMIT 5
          """,
          user_id,
      )
      if not rows:
          return "我查了一下，你当前暂无竞拍记录。进入直播间后可以对正在竞拍的商品出价。"
      lines = ["我查到你最近的竞拍记录如下："]
      for row in rows:
          status = {"RUNNING": "竞拍中", "ENDED": "已结束", "CANCELLED": "已取消", "PENDING": "待开拍"}.get(row["status"], row["status"])
          lead = "当前领先或已拍中" if row["highestBidderId"] == user_id else "暂未领先"
          lines.append(f"{row['productTitle']}，出价 {row['amount']} 元，{status}，{lead}。")
      return "\n".join(lines)

    if any(keyword in message for keyword in ["地址", "收货", "账号", "邮箱", "昵称"]):
      user = await pool.fetchrow('SELECT nickname, email FROM "User" WHERE id = $1', user_id)
      addresses = await pool.fetch(
          'SELECT name, phone, detail, "isDefault" FROM "Address" WHERE "userId" = $1 ORDER BY "isDefault" DESC, "updatedAt" DESC LIMIT 5',
          user_id,
      )
      if not user:
          return "我暂时没有查到你的账号信息，请重新登录后再试。"
      lines = [f"你的账号昵称是 {user['nickname']}，邮箱是 {user['email']}。"]
      if addresses:
          lines.append("当前收货地址：")
          for row in addresses:
              prefix = "默认地址：" if row["isDefault"] else "地址："
              lines.append(f"{prefix}{row['name']}，{row['phone']}，{row['detail']}")
      else:
          lines.append("你还没有添加收货地址，可以在我的-收货地址中新增。")
      return "\n".join(lines)

    if any(keyword in lowered for keyword in ["refund", "policy"]) or any(keyword in message for keyword in ["退款", "规则", "保证金", "售后"]):
      return policy_for(message)

    return "你好，我是 LiveBidX 在线客服。你可以问我订单状态、竞拍记录、收货地址、退款政策、发货规则或保证金规则。"


async def stream_chat(payload: ChatRequest) -> AsyncIterator[str]:
    yield sse("tool_call", {"name": "support_router", "args": {"message": payload.message}})

    try:
        if has_llm_config():
            agent = build_agent(get_pool(), payload.userId)
            result = await agent.ainvoke({
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": payload.message},
                ]
            })
            messages = result.get("messages", []) if isinstance(result, dict) else []
            answer = messages[-1].content if messages else ""
            if not answer:
                answer = await fallback_answer(payload.userId, payload.message)
        else:
            answer = await fallback_answer(payload.userId, payload.message)

        for chunk in [answer[index:index + 24] for index in range(0, len(answer), 24)]:
            yield sse("delta", {"text": chunk})
            await asyncio.sleep(0.01)
        yield sse("done", {})
    except Exception as error:
        yield sse("delta", {"text": f"客服助手暂时不可用：{error}"})
        yield sse("done", {})


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/chat")
async def chat(payload: ChatRequest):
    if not payload.message.strip():
        raise HTTPException(status_code=400, detail="请输入要咨询的问题")
    return StreamingResponse(stream_chat(payload), media_type="text/event-stream")
