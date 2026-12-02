import type { NormalizedRssItem } from "../src/server/modules/feeds/itemIngestion.js";
import { encryptAead, hmacSecret } from "../src/server/secrets.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    rssItem: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn()
    },
    parsedRelease: {
      findUnique: vi.fn()
    }
  },
  invalidateMatchesForParsedRelease: vi.fn()
}));

vi.mock("../src/server/db.js", () => ({ prisma: mocks.prisma }));
vi.mock("../src/server/modules/media/releaseMatchLedger.js", () => ({
  invalidateMatchesForParsedRelease: mocks.invalidateMatchesForParsedRelease
}));

const {
  normalizeFeedItem,
  upsertNormalizedRssItem
} = await import("../src/server/modules/feeds/itemIngestion.js");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("normalizeFeedItem", () => {
  it("keeps torrent and source URLs separate", () => {
    const item = normalizeFeedItem({
      title: "Example Movie 2024 1080p WEB-DL H.264-GROUP",
      guid: "feed-guid-1",
      link: "https://tracker.example/details.php?id=10",
      links: [
        {
          rel: "alternate",
          type: "text/html",
          href: "https://tracker.example/details.php?id=10"
        },
        {
          rel: "enclosure",
          type: "application/x-bittorrent",
          href: "https://tracker.example/download.php?id=10&passkey=secret"
        }
      ],
      isoDate: "2026-06-24T10:00:00Z",
      torrentContentLength: "123456"
    });

    expect(item).toEqual({
      rawTitle: "Example Movie 2024 1080p WEB-DL H.264-GROUP",
      torrentUrl: "https://tracker.example/download.php?id=10&passkey=secret",
      sourceUrl: "https://tracker.example/details.php?id=10",
      guid: "feed-guid-1",
      infoHash: undefined,
      publishDate: new Date("2026-06-24T10:00:00Z"),
      sizeBytes: 123456n
    });
  });
});

describe("upsertNormalizedRssItem", () => {
  const item = {
    rawTitle: "Example Movie 2024 1080p WEB-DL H.264-GROUP",
    torrentUrl: "https://tracker.example/download.php?id=10",
    sourceUrl: "https://tracker.example/details.php?id=10",
    guid: "guid-1",
    infoHash: "a".repeat(40),
    publishDate: new Date("2026-06-24T10:00:00Z"),
    sizeBytes: 123456n
  };

  function ingest(next: NormalizedRssItem = item) {
    return upsertNormalizedRssItem({ tenantId: "tenant-1", feedId: "feed-1", item: next });
  }

  beforeEach(() => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(null);
    mocks.prisma.rssItem.findFirst.mockResolvedValue(null);
    mocks.prisma.rssItem.create.mockResolvedValue({ id: "item-1" });
  });

  async function previouslyIngested(previous: NormalizedRssItem = item) {
    await ingest(previous);
    const { data } = mocks.prisma.rssItem.create.mock.calls[0][0];
    vi.clearAllMocks();
    return {
      ...data,
      id: "item-1",
      firstSeenAt: previous.firstSeenAt ?? new Date("2026-06-25"),
      parsedRelease: { ...data.parsedRelease.create, id: "release-1" }
    };
  }

  it("creates a parsed RSS item without storing raw payloads", async () => {
    await expect(ingest({ ...item, infoHash: undefined })).resolves.toEqual({
      itemId: "item-1", siteTorrentId: 10n, created: true, updated: false, releaseChanged: true
    });

    const { data } = mocks.prisma.rssItem.create.mock.calls[0][0];
    expect(data).toMatchObject({
      tenantId: "tenant-1",
      feedId: "feed-1",
      rawTitle: item.rawTitle,
      torrentUrl: item.torrentUrl,
      sourceUrl: item.sourceUrl,
      siteTorrentId: 10n,
      encryptedTorrentUrl: null,
      encryptedSourceUrl: null,
      dedupeKeyType: "RELEASE_SIGNATURE",
      parseStatus: "PARSED",
      parsedRelease: { create: { title: "Example Movie", year: 2024, mediaType: "MOVIE" } }
    });
    expect(JSON.stringify(data, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("v1:");
    expect(data).not.toHaveProperty("rawJsonEncrypted");
    expect(data).not.toHaveProperty("rawJsonRedacted");
  });

  it("skips a migrated item in one lookup when polled again", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(await previouslyIngested());

    await expect(ingest({ ...item, publishDate: new Date(item.publishDate) })).resolves.toEqual({
      itemId: "item-1", siteTorrentId: 10n, created: false, updated: false, releaseChanged: false
    });

    expect(mocks.prisma.rssItem.findUnique).toHaveBeenCalledTimes(1);
    const { select } = mocks.prisma.rssItem.findUnique.mock.calls[0][0];
    expect(select).toMatchObject({ parsedRelease: { select: { title: true } }, linkHash: true });
    expect(select).not.toHaveProperty("encryptedTorrentUrl");
    expect(mocks.prisma.rssItem.findFirst).not.toHaveBeenCalled();
    expect(mocks.prisma.parsedRelease.findUnique).not.toHaveBeenCalled();
    expect(mocks.prisma.rssItem.create).not.toHaveBeenCalled();
    expect(mocks.prisma.rssItem.update).not.toHaveBeenCalled();
    expect(mocks.invalidateMatchesForParsedRelease).not.toHaveBeenCalled();
  });

  it("migrates legacy URLs in one update without changing the parsed release or its matches", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue({
      ...await previouslyIngested(),
      torrentUrl: null, sourceUrl: null, siteTorrentId: null,
      encryptedTorrentUrl: encryptAead(item.torrentUrl),
      encryptedSourceUrl: encryptAead(item.sourceUrl)
    });

    await expect(ingest()).resolves.toMatchObject({ updated: true, releaseChanged: false });
    expect(mocks.prisma.rssItem.update).toHaveBeenCalledTimes(1);
    const { data } = mocks.prisma.rssItem.update.mock.calls[0][0];
    expect(data).toMatchObject({
      torrentUrl: item.torrentUrl, sourceUrl: item.sourceUrl, siteTorrentId: 10n,
      encryptedTorrentUrl: null, encryptedSourceUrl: null
    });
    expect(data).not.toHaveProperty("parsedRelease");
    expect(mocks.invalidateMatchesForParsedRelease).not.toHaveBeenCalled();
  });

  it("keeps an unextractable ID null and skips the next write", async () => {
    const noId = { ...item, torrentUrl: "magnet:?xt=urn:btih:abc", sourceUrl: undefined };
    const row = await previouslyIngested(noId);
    expect(row).toMatchObject({ siteTorrentId: null, sourceUrl: null });
    mocks.prisma.rssItem.findUnique.mockResolvedValue(row);
    await expect(ingest(noId)).resolves.toMatchObject({ updated: false, siteTorrentId: null });
    expect(mocks.prisma.rssItem.update).not.toHaveBeenCalled();
    expect(mocks.prisma.rssItem.create).not.toHaveBeenCalled();
  });

  it.each([
    ["size", { sizeBytes: 789n }],
    ["publication date", { publishDate: new Date("2025-01-01") }],
    ["source URL", { sourceUrl: "https://tracker.example/details.php?id=11" }],
    ["imported first-seen date", { firstSeenAt: new Date("2024-01-01") }]
  ] as const)("writes only the item when its %s changes", async (_field, change) => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(await previouslyIngested());
    await expect(ingest({ ...item, ...change })).resolves.toEqual({
      itemId: "item-1", siteTorrentId: 10n, created: false, updated: true, releaseChanged: false
    });

    expect(mocks.prisma.rssItem.update).toHaveBeenCalledTimes(1);
    const { data } = mocks.prisma.rssItem.update.mock.calls[0][0];
    expect(data).toMatchObject(change);
    expect(data).not.toHaveProperty("parsedRelease");
    expect(data).not.toHaveProperty("rawJsonEncrypted");
    expect(data).not.toHaveProperty("rawJsonRedacted");
    expect(mocks.invalidateMatchesForParsedRelease).not.toHaveBeenCalled();
  });

  it("skips a write when a poll omits the stored size and publication date", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(await previouslyIngested({ ...item, sizeBytes: 123n }));

    await expect(ingest({ ...item, sizeBytes: undefined, publishDate: undefined })).resolves.toMatchObject({
      updated: false, releaseChanged: false
    });
    expect(mocks.prisma.rssItem.update).not.toHaveBeenCalled();
  });

  it("fills a missing stored size when a poll supplies it", async () => {
    const previous = await previouslyIngested();
    mocks.prisma.rssItem.findUnique.mockResolvedValue({ ...previous, sizeBytes: null });

    await expect(ingest({ ...item, sizeBytes: 123n })).resolves.toMatchObject({ updated: true, releaseChanged: false });
    expect(mocks.prisma.rssItem.update).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.rssItem.update.mock.calls[0][0].data.sizeBytes).toBe(123n);
  });

  it("preserves omitted size and publication date when the source URL changes", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(await previouslyIngested());

    await expect(ingest({ ...item, sizeBytes: undefined, publishDate: undefined, sourceUrl: undefined }))
      .resolves.toMatchObject({ updated: true, releaseChanged: false });
    const { data } = mocks.prisma.rssItem.update.mock.calls[0][0];
    expect(data.sourceUrl).toBeNull();
    expect(data.sizeBytes).toBeUndefined();
    expect(data.publishDate).toBeUndefined();
  });

  it("updates the parsed release and invalidates prior matches when the title changes", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue(await previouslyIngested());
    await expect(ingest({ ...item, rawTitle: "Other Movie 2024 1080p WEB-DL H.264-GROUP" })).resolves.toEqual({
      itemId: "item-1", siteTorrentId: 10n, created: false, updated: true, releaseChanged: true
    });

    expect(mocks.prisma.rssItem.update.mock.calls[0][0].data.parsedRelease).toMatchObject({
      upsert: { create: { title: "Other Movie" }, update: { title: "Other Movie" } }
    });
    expect(mocks.invalidateMatchesForParsedRelease).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateMatchesForParsedRelease).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      parsedReleaseId: "release-1",
      staleReason: "parsed_release_changed"
    });
  });

  it("creates a missing parsed release for an otherwise unchanged item", async () => {
    mocks.prisma.rssItem.findUnique.mockResolvedValue({ ...await previouslyIngested(), parsedRelease: null });
    await expect(ingest()).resolves.toMatchObject({ updated: true, releaseChanged: true });
    expect(mocks.prisma.rssItem.update.mock.calls[0][0].data.parsedRelease).toMatchObject({
      upsert: { create: { title: "Example Movie" } }
    });
    expect(mocks.invalidateMatchesForParsedRelease).not.toHaveBeenCalled();
  });

  it("updates the dedupe key of an item found by its link hash", async () => {
    const previous = await previouslyIngested({ ...item, infoHash: undefined, guid: undefined });
    mocks.prisma.rssItem.findFirst.mockResolvedValue(previous);
    await expect(ingest({ ...item, guid: undefined })).resolves.toMatchObject({ updated: true, releaseChanged: false });

    const lookup = mocks.prisma.rssItem.findFirst.mock.calls[0][0];
    expect(lookup.where.OR).toContainEqual({ linkHash: previous.linkHash });
    expect(lookup.select).toEqual(mocks.prisma.rssItem.findUnique.mock.calls[0][0].select);
    expect(mocks.prisma.rssItem.update.mock.calls[0][0]).toMatchObject({
      where: { id_tenantId: { id: previous.id, tenantId: "tenant-1" } },
      data: { dedupeKeyType: "INFO_HASH", dedupeKeyHash: hmacSecret(item.infoHash), releaseSignature: null }
    });
  });
});
