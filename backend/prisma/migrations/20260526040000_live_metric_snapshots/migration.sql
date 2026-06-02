CREATE TABLE IF NOT EXISTS "LiveMetricSnapshot" (
  "id" TEXT NOT NULL,
  "liveSessionId" TEXT NOT NULL,
  "sampledAt" TIMESTAMP(3) NOT NULL,
  "onlineCount" INTEGER NOT NULL DEFAULT 0,
  "bidderCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "LiveMetricSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "LiveMetricSnapshot_liveSessionId_sampledAt_key" ON "LiveMetricSnapshot"("liveSessionId", "sampledAt");
CREATE INDEX IF NOT EXISTS "LiveMetricSnapshot_liveSessionId_sampledAt_idx" ON "LiveMetricSnapshot"("liveSessionId", "sampledAt");

ALTER TABLE "LiveMetricSnapshot"
ADD CONSTRAINT "LiveMetricSnapshot_liveSessionId_fkey"
FOREIGN KEY ("liveSessionId") REFERENCES "LiveSession"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
