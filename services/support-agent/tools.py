import json
from typing import Any

import asyncpg
from langchain_core.tools import tool

from policies import policy_for


def to_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def order_status(status: str) -> str:
    return {
        "PENDING_PAYMENT": "待支付",
        "PAID": "待发货",
        "SHIPPED": "已发货",
        "COMPLETED": "已完成",
        "CANCELLED": "已取消",
    }.get(status, status)


def auction_status(status: str) -> str:
    return {
        "PENDING": "待开拍",
        "RUNNING": "竞拍中",
        "ENDED": "已结束",
        "CANCELLED": "已取消",
    }.get(status, status)


def build_tools(pool: asyncpg.Pool, user_id: str):
    @tool
    async def get_user_orders() -> str:
        """查询当前用户最近 20 条订单。"""
        rows = await pool.fetch(
            """
            SELECT o.id, o.status, o.amount, o."shippingFee", o."createdAt",
                   p.title AS "productTitle", ls.title AS "liveTitle"
            FROM "Order" o
            JOIN "Product" p ON p.id = o."productId"
            LEFT JOIN "Auction" a ON a.id = o."auctionId"
            LEFT JOIN "LiveSession" ls ON ls.id = a."liveSessionId"
            WHERE o."buyerId" = $1
            ORDER BY o."createdAt" DESC
            LIMIT 20
            """,
            user_id,
        )
        return to_json([
            {
                "订单号": row["id"],
                "商品": row["productTitle"],
                "直播": row["liveTitle"] or "直播拍卖",
                "状态": order_status(row["status"]),
                "实付金额": row["amount"],
                "运费": row["shippingFee"],
                "下单时间": row["createdAt"],
            }
            for row in rows
        ])

    @tool
    async def get_user_bids() -> str:
        """查询当前用户最近 30 条竞拍记录。"""
        rows = await pool.fetch(
            """
            SELECT b.id, b.amount, b."createdAt", a.status, a."currentPrice",
                   a."highestBidderId", p.title AS "productTitle"
            FROM "Bid" b
            JOIN "Auction" a ON a.id = b."auctionId"
            JOIN "Product" p ON p.id = a."productId"
            WHERE b."userId" = $1
            ORDER BY b."createdAt" DESC
            LIMIT 30
            """,
            user_id,
        )
        return to_json([
            {
                "商品": row["productTitle"],
                "我的出价": row["amount"],
                "当前价": row["currentPrice"],
                "竞拍状态": auction_status(row["status"]),
                "是否领先或拍中": row["highestBidderId"] == user_id,
                "出价时间": row["createdAt"],
            }
            for row in rows
        ])

    @tool
    async def get_user_info() -> str:
        """查询当前用户昵称、邮箱和收货地址。"""
        user = await pool.fetchrow(
            'SELECT id, nickname, email, "createdAt" FROM "User" WHERE id = $1',
            user_id,
        )
        addresses = await pool.fetch(
            """
            SELECT name, phone, detail, "isDefault", "updatedAt"
            FROM "Address"
            WHERE "userId" = $1
            ORDER BY "isDefault" DESC, "updatedAt" DESC
            LIMIT 10
            """,
            user_id,
        )
        return to_json({
            "昵称": user["nickname"] if user else "",
            "邮箱": user["email"] if user else "",
            "注册时间": user["createdAt"] if user else "",
            "收货地址": [
                {
                    "收货人": row["name"],
                    "手机号": row["phone"],
                    "详细地址": row["detail"],
                    "默认地址": row["isDefault"],
                }
                for row in addresses
            ],
        })

    @tool
    async def get_policy_info(topic: str) -> str:
        """查询 LiveBidX 平台政策。topic 可以是退款、发货、竞拍规则、保证金、支付等。"""
        return policy_for(topic)

    return [get_user_orders, get_user_bids, get_user_info, get_policy_info]
