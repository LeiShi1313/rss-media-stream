import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { backfillItemUrls } from "../src/server/modules/items/itemUrlBackfill.js";
import { encryptAead } from "../src/server/secrets.js";

function setup() {
  const findMany = vi.fn().mockResolvedValue([]);
  const executeRaw = vi.fn().mockResolvedValue(1);
  const prisma = { rssItem: { findMany }, $executeRaw: executeRaw } as unknown as PrismaClient;
  return { findMany, executeRaw, prisma };
}

function row(id: string, torrent: string, source: string | null = null) {
  return {
    id, feedId: "feed-a", feed: { name: "Tracker" }, torrentUrl: null,
    encryptedTorrentUrl: encryptAead(torrent), encryptedSourceUrl: source === null ? null : encryptAead(source)
  };
}

describe("item URL backfill", () => {
  it("defaults to dry run and shows bounded, redacted URL shapes per feed", async () => {
    const { findMany, executeRaw, prisma } = setup();
    findMany.mockResolvedValueOnce([
      row("1", "https://user:password@tracker.example/short/long-key.123?passkey=secret&x=short-token#fragment"),
      row("2", "not a URL with passkey=secret"),
      row("3", "https://another.example/path"),
      row("4", "https://fourth.example/path"),
      { ...row("5", "https://tracker.example/download.php?id=5"), feedId: "feed-b", feed: { name: "Tracker B" } }
    ]);
    const result = await backfillItemUrls(prisma);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { torrentUrl: null, encryptedTorrentUrl: { not: null } }, orderBy: { id: "asc" }, take: 1000
    });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      dryRun: true, scanned: 5, decryptFailed: 0, withSiteTorrentId: 1, withoutSiteTorrentId: 4, written: 0,
      feeds: [
        {
          feedId: "feed-a", feedName: "Tracker", scanned: 4, decryptFailed: 0, withSiteTorrentId: 0,
          withoutSiteTorrentId: 4, exampleUrlShapes: [
            "host=tracker.example path=/short/<...> query=passkey=<...>&x=<...>",
            "<unparseable URL>", "host=another.example path=/path"
          ]
        },
        { feedId: "feed-b", scanned: 1, withSiteTorrentId: 1, exampleUrlShapes: [] }
      ]
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|long-key|short-token|fragment|password|https?:\/\//);
  });

  it("binds four aligned arrays, skips decryption failures, and advances past a failed last row", async () => {
    const { findMany, executeRaw, prisma } = setup();
    const torrent = "https://tracker.example/download.php?id=999999999999999999";
    const source = "https://tracker.example/detail/5";
    const unknown = "magnet:?xt=urn:btih:abcdef";
    findMany.mockResolvedValueOnce([
      row("a", torrent, source),
      row("b", unknown),
      { ...row("c", unknown), encryptedSourceUrl: "corrupt" }
    ]).mockResolvedValueOnce([{ ...row("d", unknown), encryptedTorrentUrl: "corrupt" }]);
    const result = await backfillItemUrls(prisma, { apply: true, batchSize: 3, feedId: "feed-a", limit: 4 });
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0]).toMatchObject({ where: { id: { gt: "c" }, feedId: "feed-a" }, take: 1 });
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [sql, ...arrays] = executeRaw.mock.calls[0];
    const statement = sql.join("?").replace(/\s+/g, " ");
    expect(statement).toContain('WHERE i.id = v.id AND i."torrentUrl" IS NULL');
    expect(statement).toContain("unnest( ?::text[], ?::text[], ?::text[], ?::bigint[]");
    expect(statement).not.toMatch(/updatedAt|encrypted|privatersskey/);
    expect(arrays).toEqual([["a", "b"], [torrent, unknown], [source, null], [999999999999999999n, null]]);
    expect(result).toMatchObject({
      scanned: 4, withSiteTorrentId: 1, withoutSiteTorrentId: 1, decryptFailed: 2, written: 1,
      feeds: [{ scanned: 4, withSiteTorrentId: 1, withoutSiteTorrentId: 1, decryptFailed: 2 }]
    });
  });

  it("reports progress every 50 batches", async () => {
    const { findMany, prisma } = setup();
    for (let index = 1; index <= 51; index++) findMany.mockResolvedValueOnce([row(String(index), "magnet:")]);
    const onProgress = vi.fn();
    await backfillItemUrls(prisma, { batchSize: 1, onProgress });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledWith({ event: "progress", scanned: 50, rowsPerSecond: expect.any(Number) });
  });
});
