ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "LiveReminder" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "liveSessionId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "LiveReminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LiveReminder_userId_liveSessionId_key" ON "LiveReminder"("userId", "liveSessionId");
CREATE INDEX "LiveReminder_userId_idx" ON "LiveReminder"("userId");
CREATE INDEX "LiveReminder_liveSessionId_idx" ON "LiveReminder"("liveSessionId");

ALTER TABLE "LiveReminder" ADD CONSTRAINT "LiveReminder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LiveReminder" ADD CONSTRAINT "LiveReminder_liveSessionId_fkey" FOREIGN KEY ("liveSessionId") REFERENCES "LiveSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
