-- High-frequency list, detail, sweep, and bid-history access paths.
CREATE INDEX "Product_hostId_status_createdAt_idx" ON "Product"("hostId", "status", "createdAt");

CREATE INDEX "LiveSession_status_scheduledAt_idx" ON "LiveSession"("status", "scheduledAt");
CREATE INDEX "LiveSession_hostId_status_scheduledAt_idx" ON "LiveSession"("hostId", "status", "scheduledAt");

CREATE INDEX "Auction_status_createdAt_idx" ON "Auction"("status", "createdAt");
CREATE INDEX "Auction_status_endTime_idx" ON "Auction"("status", "endTime");
CREATE INDEX "Auction_hostId_status_createdAt_idx" ON "Auction"("hostId", "status", "createdAt");
CREATE INDEX "Auction_liveSessionId_status_createdAt_idx" ON "Auction"("liveSessionId", "status", "createdAt");
CREATE INDEX "Auction_productId_status_idx" ON "Auction"("productId", "status");

CREATE INDEX "Bid_auctionId_amount_idx" ON "Bid"("auctionId", "amount");
CREATE INDEX "Bid_auctionId_createdAt_idx" ON "Bid"("auctionId", "createdAt");
CREATE INDEX "Bid_userId_createdAt_idx" ON "Bid"("userId", "createdAt");

CREATE INDEX "Order_buyerId_createdAt_idx" ON "Order"("buyerId", "createdAt");
CREATE INDEX "Order_buyerId_status_createdAt_idx" ON "Order"("buyerId", "status", "createdAt");
