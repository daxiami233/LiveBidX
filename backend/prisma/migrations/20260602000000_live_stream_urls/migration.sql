ALTER TABLE "LiveSession"
ADD COLUMN "streamKey" TEXT,
ADD COLUMN "pushUrl" TEXT,
ADD COLUMN "playUrl" TEXT,
ADD COLUMN "streamMode" TEXT NOT NULL DEFAULT 'SRS',
ADD COLUMN "mockVideoUrl" TEXT,
ADD COLUMN "streamStartedAt" TIMESTAMP(3),
ADD COLUMN "streamEndedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "LiveSession_streamKey_key" ON "LiveSession"("streamKey");
