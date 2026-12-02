-- AlterTable
ALTER TABLE "RssFeed" ADD COLUMN     "lastNewItemAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "FeedPollLog" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "feedId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "errorCode" TEXT,
    "httpStatus" INTEGER,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "unchangedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "minSiteTorrentId" BIGINT,
    "maxSiteTorrentId" BIGINT,
    "overlapsPrevious" BOOLEAN,

    CONSTRAINT "FeedPollLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedGap" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "feedId" TEXT NOT NULL,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "previousPollAt" TIMESTAMP(3),
    "afterSiteTorrentId" BIGINT,
    "beforeSiteTorrentId" BIGINT,
    "windowItemCount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolvedAt" TIMESTAMP(3),
    "note" TEXT,

    CONSTRAINT "FeedGap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FeedPollLog_feedId_startedAt_idx" ON "FeedPollLog"("feedId", "startedAt");

-- CreateIndex
CREATE INDEX "FeedGap_feedId_status_idx" ON "FeedGap"("feedId", "status");

-- CreateIndex
CREATE INDEX "FeedGap_tenantId_status_detectedAt_idx" ON "FeedGap"("tenantId", "status", "detectedAt");

-- AddForeignKey
ALTER TABLE "FeedPollLog" ADD CONSTRAINT "FeedPollLog_feedId_tenantId_fkey" FOREIGN KEY ("feedId", "tenantId") REFERENCES "RssFeed"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedGap" ADD CONSTRAINT "FeedGap_feedId_tenantId_fkey" FOREIGN KEY ("feedId", "tenantId") REFERENCES "RssFeed"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

