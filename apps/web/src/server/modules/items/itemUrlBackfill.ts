import type { PrismaClient } from "@prisma/client";
import { extractSiteTorrentId } from "@rss-media/shared/rss";
import { itemSourceUrl, itemTorrentUrl } from "./itemUrls.js";

type BackfillOptions = {
  apply?: boolean;
  batchSize?: number;
  feedId?: string;
  limit?: number;
  onProgress?: (event: { event: "progress"; scanned: number; rowsPerSecond: number }) => void;
};

function counts() {
  return { scanned: 0, decryptFailed: 0, withSiteTorrentId: 0, withoutSiteTorrentId: 0 };
}

type FeedStats = ReturnType<typeof counts> & {
  feedId: string;
  feedName: string;
  exampleUrlShapes: string[];
};

function urlShape(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "magnet:") {
      return "<unsupported URL>";
    }
    const path = url.pathname.replace(/[^/]{8,}/g, "<...>");
    const query = Array.from(url.searchParams.keys(), key =>
      `${/^[a-zA-Z0-9_.-]+$/.test(key) ? key : "<...>"}=<...>`
    ).join("&");
    return `host=${url.host || "<none>"} path=${path}${query ? " query=" + query : ""}`;
  } catch {
    return "<unparseable URL>";
  }
}

export async function backfillItemUrls(
  prisma: Pick<PrismaClient, "rssItem" | "$executeRaw">,
  { apply = false, batchSize = 1000, feedId, limit, onProgress }: BackfillOptions = {}
) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 2147483647) {
    throw new Error("batch-size must be a positive 32-bit integer");
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error("limit must be a non-negative safe integer");
  }
  const totals = counts();
  const feeds = new Map<string, FeedStats>();
  const startedAt = Date.now();
  let cursor: string | undefined;
  let batches = 0;
  let written = 0;

  while (limit === undefined || totals.scanned < limit) {
    const rows = await prisma.rssItem.findMany({
      where: {
        torrentUrl: null,
        encryptedTorrentUrl: { not: null },
        feedId,
        id: cursor === undefined ? undefined : { gt: cursor }
      },
      orderBy: { id: "asc" },
      take: limit === undefined ? batchSize : Math.min(batchSize, limit - totals.scanned),
      select: {
        id: true, feedId: true, feed: { select: { name: true } },
        torrentUrl: true, encryptedTorrentUrl: true, encryptedSourceUrl: true
      }
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    const batch: { id: string; torrentUrl: string; sourceUrl: string | null; siteTorrentId: bigint | null }[] = [];
    for (const row of rows) {
      let feed = feeds.get(row.feedId);
      if (!feed) {
        feed = { feedId: row.feedId, feedName: row.feed.name, ...counts(), exampleUrlShapes: [] };
        feeds.set(row.feedId, feed);
      }
      feed.scanned++;
      totals.scanned++;
      let torrentUrl: string | null;
      let sourceUrl: string | null;
      try {
        torrentUrl = itemTorrentUrl(row);
        sourceUrl = itemSourceUrl({ sourceUrl: null, encryptedSourceUrl: row.encryptedSourceUrl });
      } catch {
        feed.decryptFailed++;
        totals.decryptFailed++;
        continue;
      }
      if (torrentUrl === null) throw new Error("Selected row has no legacy torrent URL");
      const siteTorrentId = extractSiteTorrentId(torrentUrl, sourceUrl) ?? null;
      const counter = siteTorrentId === null ? "withoutSiteTorrentId" : "withSiteTorrentId";
      feed[counter]++;
      totals[counter]++;
      if (siteTorrentId === null && feed.exampleUrlShapes.length < 3) {
        for (const url of [torrentUrl, sourceUrl]) {
          if (url === null || feed.exampleUrlShapes.length === 3) break;
          const shape = urlShape(url);
          if (!feed.exampleUrlShapes.includes(shape)) feed.exampleUrlShapes.push(shape);
        }
      }
      if (apply) batch.push({ id: row.id, torrentUrl, sourceUrl, siteTorrentId });
    }

    if (batch.length) {
      written += await prisma.$executeRaw`
        UPDATE "RssItem" AS i
        SET "torrentUrl" = v.torrent_url, "sourceUrl" = v.source_url, "siteTorrentId" = v.site_torrent_id
        FROM (SELECT * FROM unnest(
          ${batch.map(row => row.id)}::text[], ${batch.map(row => row.torrentUrl)}::text[],
          ${batch.map(row => row.sourceUrl)}::text[], ${batch.map(row => row.siteTorrentId)}::bigint[]
        ) AS t(id, torrent_url, source_url, site_torrent_id)) v
        WHERE i.id = v.id AND i."torrentUrl" IS NULL
      `;
    }
    batches++;
    if (batches % 50 === 0) {
      const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000);
      onProgress?.({ event: "progress", scanned: totals.scanned, rowsPerSecond: Math.round(totals.scanned / seconds) });
    }
  }

  return { event: "finished", dryRun: !apply, ...totals, written, feeds: [...feeds.values()] };
}
