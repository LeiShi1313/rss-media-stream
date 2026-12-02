import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    rssFeed: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn()
    }
  },
  publishTenantEvent: vi.fn(),
  listItems: vi.fn(),
  invalidateMatchesForParsedRelease: vi.fn(),
  matchParsedReleaseForItem: vi.fn(),
  evaluateAutoDownloadsForItem: vi.fn(),
  upsertNormalizedRssItem: vi.fn(),
  fetchFeedXml: vi.fn(),
  parseString: vi.fn()
}));

vi.mock(import("../src/server/modules/feeds/itemIngestion.js"), async (importOriginal) => ({
  ...await importOriginal(),
  upsertNormalizedRssItem: mocks.upsertNormalizedRssItem
}));
vi.mock("../src/server/modules/feeds/feedFetch.js", () => ({ fetchFeedXml: mocks.fetchFeedXml }));
vi.mock("rss-parser", () => ({
  default: class MockParser {
    parseString = mocks.parseString;
  }
}));
vi.mock("../src/server/db.js", () => ({ prisma: mocks.prisma }));
vi.mock("../src/server/core/events.js", () => ({
  publishTenantEvent: mocks.publishTenantEvent
}));
vi.mock("../src/server/modules/items/items.service.js", () => ({
  listItems: mocks.listItems
}));
vi.mock("../src/server/modules/media/releaseMatcher.js", () => ({
  invalidateMatchesForParsedRelease: mocks.invalidateMatchesForParsedRelease,
  matchParsedReleaseForItem: mocks.matchParsedReleaseForItem
}));
vi.mock("../src/server/modules/subscriptions/subscriptionAutomation.js", () => ({
  evaluateAutoDownloadsForItem: mocks.evaluateAutoDownloadsForItem
}));

const {
  createFeed,
  deleteFeed,
  listFeeds,
  nextAttemptAfterFailure,
  refreshFeed
} = await import("../src/server/modules/feeds/feeds.service.js");
const { encryptAead } = await import("../src/server/secrets.js");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.fetchFeedXml.mockResolvedValue("<rss/>");
  mocks.parseString.mockResolvedValue({ items: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("feed service deletion", () => {
  it("serializes required nullable feed fields as JSON values", async () => {
    mocks.prisma.rssFeed.findMany.mockResolvedValue([{
      id: "feed-1",
      name: "Audience",
      encryptedUrl: null,
      encryptedRequestHeadersJson: null,
      pollIntervalSeconds: 600,
      enabled: true,
      lastPolledAt: new Date("2026-08-10T12:00:00.000Z"),
      lastError: null,
      deletedAt: null,
      _count: { items: 12 }
    }]);

    const feeds = JSON.parse(JSON.stringify(await listFeeds("tenant-1")));

    expect(feeds).toEqual([{
      id: "feed-1",
      name: "Audience",
      urlPreview: null,
      hasRequestHeaders: false,
      enabled: true,
      pollIntervalSeconds: 600,
      lastPolledAt: "2026-08-10T12:00:00.000Z",
      lastError: null,
      deletedAt: null,
      itemCount: 12
    }]);
  });

  it("retires the feed URL without deleting the feed row or its items", async () => {
    mocks.prisma.rssFeed.findFirst.mockResolvedValue({ id: "feed-1" });
    mocks.prisma.rssFeed.update.mockResolvedValue({ id: "feed-1" });

    await expect(deleteFeed("tenant-1", "feed-1")).resolves.toEqual({ id: "feed-1" });

    expect(mocks.prisma.rssFeed.delete).not.toHaveBeenCalled();
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith({
      where: { id_tenantId: { id: "feed-1", tenantId: "tenant-1" } },
      data: {
        encryptedUrl: null,
        urlHash: null,
        encryptedRequestHeadersJson: null,
        enabled: false,
        deletedAt: expect.any(Date),
        lastError: null
      }
    });
  });

  it("stores optional request headers encrypted when creating a feed", async () => {
    mocks.prisma.rssFeed.create.mockResolvedValue({ id: "feed-1" });

    await expect(createFeed({
      name: "Private tracker",
      url: "https://example.invalid/rss",
      requestHeaders: {
        cookie: "session=value",
        "user-agent": "Test Agent"
      },
      pollIntervalSeconds: 600,
      enabled: true
    }, {
      tenantId: "tenant-1",
      userId: "user-1"
    })).resolves.toEqual({ id: "feed-1" });

    expect(mocks.prisma.rssFeed.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        encryptedUrl: expect.any(String),
        urlHash: expect.any(String),
        encryptedRequestHeadersJson: expect.any(String)
      }),
      select: { id: true }
    });
  });

  it("excludes retired feeds from feed management", async () => {
    mocks.prisma.rssFeed.findMany.mockResolvedValue([]);

    await expect(listFeeds("tenant-1")).resolves.toEqual([]);

    expect(mocks.prisma.rssFeed.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: "tenant-1", deletedAt: null }
    }));
  });

  it("does not refresh retired feeds or feeds without a URL", async () => {
    mocks.prisma.rssFeed.findFirst.mockResolvedValue(null);

    await expect(refreshFeed("feed-1", {
      tenantId: "tenant-1",
      actor: "worker"
    })).resolves.toMatchObject({
      created: 0,
      updated: 0,
      changed: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0
    });

    expect(mocks.prisma.rssFeed.findFirst).toHaveBeenCalledWith({
      where: {
        id: "feed-1",
        tenantId: "tenant-1",
        enabled: true,
        deletedAt: null,
        encryptedUrl: { not: null }
      }
    });
  });
});

describe("feed refresh counters", () => {
  it("counts all unchanged items without reporting updates", async () => {
    mocks.prisma.rssFeed.findFirst.mockResolvedValue({
      id: "feed-1",
      encryptedUrl: encryptAead("https://example.invalid/rss"),
      pollIntervalSeconds: 300
    });
    mocks.parseString.mockResolvedValue({ items: [1, 2].map((id) => ({
      title: `Movie ${id}`,
      enclosure: { url: `https://example.invalid/${id}.torrent` }
    })) });
    mocks.upsertNormalizedRssItem.mockResolvedValue({ created: false, updated: false, releaseChanged: false });

    await expect(refreshFeed("feed-1", { tenantId: "tenant-1", actor: "worker" })).resolves.toMatchObject({
      created: 0, updated: 0, changed: 0, unchanged: 2, skipped: 0
    });
  });
});

describe("feed refresh scheduling", () => {
  const now = new Date("2026-08-10T12:00:00.000Z");
  const url = "https://example.invalid/rss";
  const ctx = { tenantId: "tenant-1", actor: { userId: "user-1" } };
  const config = {} as never;
  const items = [1, 2, 3].map((id) => ({
    title: `Movie ${id}`,
    enclosure: { url: `https://example.invalid/${id}.torrent` }
  }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mocks.prisma.rssFeed.findFirst.mockResolvedValue({
      id: "feed-1",
      tenantId: "tenant-1",
      encryptedUrl: encryptAead(url),
      encryptedRequestHeadersJson: encryptAead(JSON.stringify({ "user-agent": "Test Agent" })),
      pollIntervalSeconds: 300,
      consecutiveFailures: 1
    });
    mocks.parseString.mockResolvedValue({ items });
  });

  it("advances the next attempt and clears prior failures for an empty feed", async () => {
    mocks.parseString.mockResolvedValue({ items: [] });
    await refreshFeed("feed-1", ctx);
    expect(mocks.fetchFeedXml).toHaveBeenCalledWith(url, { "User-Agent": "Test Agent" });
    expect(mocks.parseString).toHaveBeenCalledWith("<rss/>");
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith({
      where: { id_tenantId: { id: "feed-1", tenantId: "tenant-1" } },
      data: {
        consecutiveFailures: 0,
        lastPolledAt: now,
        nextAttemptAt: new Date("2026-08-10T12:05:00.000Z"),
        lastError: null
      }
    });
  });

  it("continues after a bad item and schedules the normal interval", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsertNormalizedRssItem
      .mockResolvedValueOnce({ created: true, itemId: "item-1" })
      .mockRejectedValueOnce(new Error("bad item?passkey=secret"))
      .mockResolvedValueOnce({ created: true, itemId: "item-3" });

    await expect(refreshFeed("feed-1", ctx)).resolves.toMatchObject({ created: 2, failed: 1 });
    expect(log).toHaveBeenCalledWith("Item ingestion failed for feed feed-1", "bad item?passkey=[REDACTED]");
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        consecutiveFailures: 0,
        lastPolledAt: now,
        nextAttemptAt: new Date("2026-08-10T12:05:00.000Z"),
        lastError: "1 of 3 items failed: bad item?passkey=[REDACTED]"
      }
    }));
  });

  it.each(["fetch", "parse", "all items"])("backs off without changing last success after %s failure", async (failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let message = "upstream failed";
    if (failure === "fetch") mocks.fetchFeedXml.mockRejectedValue(new Error(message));
    if (failure === "parse") mocks.parseString.mockRejectedValue(new Error(message));
    if (failure === "all items") {
      mocks.upsertNormalizedRssItem.mockRejectedValueOnce(new Error("first error")).mockRejectedValue(new Error("later error"));
      message = "3 of 3 items failed: first error";
    }

    await expect(refreshFeed("feed-1", ctx)).rejects.toThrow(`RSS refresh failed: ${message}`);
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith({
      where: { id_tenantId: { id: "feed-1", tenantId: "tenant-1" } },
      data: {
        consecutiveFailures: { increment: 1 },
        nextAttemptAt: nextAttemptAfterFailure(now, 2, 300),
        lastError: message
      }
    });
  });

  it("queues new and release-changed items when inline enrichment is disabled", async () => {
    mocks.upsertNormalizedRssItem
      .mockResolvedValueOnce({ created: true, itemId: "item-1" })
      .mockResolvedValueOnce({ updated: true, releaseChanged: true, itemId: "item-2" })
      .mockResolvedValueOnce({ updated: true, releaseChanged: false, itemId: "item-3" });
    const result = await refreshFeed("feed-1", ctx, { config, enrichInline: false });
    expect(result.enrichment).toEqual({ attempted: 0, matched: 0, unmatched: 0, queued: 2, failed: 0, reasons: {} });
    expect(result.subscriptions).toEqual({ evaluatedItems: 0, downloadJobsCreated: 0, failed: 0 });
    expect(mocks.matchParsedReleaseForItem).not.toHaveBeenCalled();
    expect(mocks.evaluateAutoDownloadsForItem).not.toHaveBeenCalled();
    expect(mocks.publishTenantEvent).toHaveBeenCalledWith({
      tenantId: ctx.tenantId, type: "feed.refresh", data: { feedId: "feed-1", ...result }
    });
  });

  it("enriches and evaluates subscriptions inline by default", async () => {
    mocks.parseString.mockResolvedValue({ items: items.slice(0, 1) });
    mocks.upsertNormalizedRssItem.mockResolvedValue({ created: true, itemId: "item-1" });
    mocks.matchParsedReleaseForItem.mockResolvedValue({ status: "MATCHED" });
    mocks.evaluateAutoDownloadsForItem.mockResolvedValue([{ id: "job-1" }]);

    const result = await refreshFeed("feed-1", ctx, { config });
    expect(mocks.matchParsedReleaseForItem).toHaveBeenCalledWith({ tenantId: ctx.tenantId, itemId: "item-1", config });
    expect(mocks.evaluateAutoDownloadsForItem).toHaveBeenCalledWith({ tenantId: ctx.tenantId, itemId: "item-1", config });
    expect(result.enrichment).toMatchObject({ attempted: 1, matched: 1, queued: 0 });
    expect(result.subscriptions).toEqual({ evaluatedItems: 1, downloadJobsCreated: 1, failed: 0 });
  });

  it.each([
    [1, 300, 60], [2, 300, 120], [3, 300, 240], [4, 300, 300], [10, 86400, 3600]
  ])("schedules failure %i at interval %i after %i seconds", (failures, interval, seconds) => {
    expect(nextAttemptAfterFailure(now, failures, interval)).toEqual(new Date(now.getTime() + seconds * 1000));
  });
});
