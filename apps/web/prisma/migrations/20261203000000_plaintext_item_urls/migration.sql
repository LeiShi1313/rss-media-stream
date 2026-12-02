-- AlterTable
ALTER TABLE "RssItem" ALTER COLUMN "encryptedTorrentUrl" DROP NOT NULL,
ADD COLUMN     "torrentUrl" TEXT,
ADD COLUMN     "sourceUrl" TEXT,
ADD COLUMN     "siteTorrentId" BIGINT;

-- CreateIndex
CREATE INDEX "RssItem_feedId_siteTorrentId_idx" ON "RssItem"("feedId", "siteTorrentId");
