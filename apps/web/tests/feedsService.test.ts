import { FeedFetchError } from "../src/server/modules/feeds/feedFetch.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    feedPollLog: { create: vi.fn() },
    feedGap: { create: vi.fn() },
    rssItem: { findFirst: vi.fn(), aggregate: vi.fn() },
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
vi.mock(import("../src/server/modules/feeds/feedFetch.js"), async (importOriginal) => ({
  ...await importOriginal(), fetchFeedXml: mocks.fetchFeedXml
}));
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
  mocks.prisma.rssItem.aggregate.mockResolvedValue({ _max: { siteTorrentId: null } });
  mocks.prisma.feedGap.create.mockResolvedValue({ id: "gap-1" });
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
      consecutiveFailures: 2,
      lastNewItemAt: new Date("2026-07-01T00:00:00Z"),
      _count: { items: 12, gaps: 3 }
    }]);

    const feeds = JSON.parse(JSON.stringify(await listFeeds("tenant-1")));

    expect(mocks.prisma.rssFeed.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: { _count: { select: { items: true, gaps: { where: { status: "OPEN" } } } } }
    }));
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
      consecutiveFailures: 2,
      lastNewItemAt: "2026-07-01T00:00:00.000Z",
      openGapCount: 3,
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

    expect(mocks.prisma.feedPollLog.create).not.toHaveBeenCalled();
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
      consecutiveFailures: 1,
      lastNewItemAt: null,
      lastPolledAt: null
    });
    mocks.parseString.mockResolvedValue({ items });
  });

  it("schedules an empty feed normally and preserves its failure count", async () => {
    mocks.parseString.mockResolvedValue({ items: [] });
    await refreshFeed("feed-1", ctx);
    expect(mocks.fetchFeedXml).toHaveBeenCalledWith(url, { "User-Agent": "Test Agent" });
    expect(mocks.parseString).toHaveBeenCalledWith("<rss/>");
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith({
      where: { id_tenantId: { id: "feed-1", tenantId: "tenant-1" } },
      data: {
        lastPolledAt: now,
        nextAttemptAt: new Date("2026-08-10T12:05:00.000Z"),
        lastError: "Feed returned no items"
      }
    });
    expectPoll({ outcome: "EMPTY", overlapsPrevious: null, itemCount: 0 });
    expect(mocks.prisma.feedGap.create).not.toHaveBeenCalled();
  });

  it("continues after a bad item and schedules the normal interval", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsertNormalizedRssItem
      .mockResolvedValueOnce({ created: true, itemId: "item-1" })
      .mockRejectedValueOnce(new Error("bad item?passkey=secret"))
      .mockResolvedValueOnce({ created: true, itemId: "item-3" });

    await expect(refreshFeed("feed-1", ctx)).resolves.toMatchObject({ created: 2, failed: 1 });
    expectPoll({ outcome: "PARTIAL", createdCount: 2, failedCount: 1 });
    expect(log).toHaveBeenCalledWith("Item ingestion failed for feed feed-1", "bad item?passkey=[REDACTED]");
    expect(mocks.prisma.rssFeed.update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        consecutiveFailures: 0,
        lastNewItemAt: now,
        lastPolledAt: now,
        nextAttemptAt: new Date("2026-08-10T12:05:00.000Z"),
        lastError: "1 of 3 items failed: bad item?passkey=[REDACTED]"
      }
    }));
  });

  it.each(["fetch", "parse", "all items"])("backs off without changing last success after %s failure", async (failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let message = "upstream failed";
    if (failure === "fetch") {
      const error = new FeedFetchError("ECONNREFUSED");
      message = error.message;
      mocks.fetchFeedXml.mockRejectedValue(error);
    }
    if (failure === "parse") mocks.parseString.mockRejectedValue(new Error(message));
    if (failure === "all items") {
      mocks.upsertNormalizedRssItem.mockRejectedValueOnce(new Error("first error")).mockRejectedValue(new Error("later error"));
      message = "3 of 3 items failed: first error";
    }

    await expect(refreshFeed("feed-1", ctx)).rejects.toThrow(`RSS refresh failed: ${message}`);
    expectPoll({
      outcome: "FAILED", overlapsPrevious: null,
      errorCode: failure === "fetch" ? "ECONNREFUSED" : failure === "parse" ? "XML_PARSE" : "ITEMS_FAILED"
    });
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

function expectPoll(fields: Record<string, unknown>) {
  expect(mocks.prisma.feedPollLog.create).toHaveBeenCalledTimes(1);
  expect(mocks.prisma.feedPollLog.create).toHaveBeenCalledWith({ data: expect.objectContaining(fields) });
}

describe("feed poll history and window overlap", () => {
  const previous = new Date("2026-11-01T00:00:00Z");
  const feed = {
    id: "feed-1", tenantId: "tenant-1", encryptedUrl: encryptAead("https://example.invalid/rss"),
    lastNewItemAt: previous, lastPolledAt: previous, pollIntervalSeconds: 600, consecutiveFailures: 0
  };
  const refresh = () => refreshFeed(feed.id, { actor: "worker", tenantId: feed.tenantId });

  beforeEach(() => {
    mocks.prisma.rssFeed.findFirst.mockResolvedValue(feed);
    mocks.parseString.mockResolvedValue({ items: [{ title: "Movie", link: "https://example.invalid/movie.torrent" }] });
    mocks.upsertNormalizedRssItem.mockResolvedValue({ itemId: "new", created: true, siteTorrentId: 99n });
    mocks.prisma.rssItem.aggregate.mockResolvedValue({ _max: { siteTorrentId: 42n } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("records counts and ID bounds when even one item overlaps despite large ID holes", async () => {
    const item = { title: "Movie", link: "https://example.invalid/movie.torrent" };
    mocks.parseString.mockResolvedValue({ items: [item, item, {}, item] });
    mocks.upsertNormalizedRssItem
      .mockResolvedValueOnce({ itemId: "old", updated: true, siteTorrentId: 900n })
      .mockResolvedValueOnce({ itemId: "older", updated: false, siteTorrentId: 12n });
    await refresh();
    expectPoll({
      feedId: feed.id, tenantId: feed.tenantId, outcome: "OK", overlapsPrevious: true,
      updatedCount: 1, unchangedCount: 1, createdCount: 1, skippedCount: 1, failedCount: 0, itemCount: 3,
      startedAt: expect.any(Date), durationMs: expect.any(Number), minSiteTorrentId: 12n, maxSiteTorrentId: 900n
    });
    expect(mocks.prisma.rssItem.findFirst).not.toHaveBeenCalled();
    expect(mocks.prisma.rssItem.aggregate).not.toHaveBeenCalled();
    expect(mocks.prisma.feedGap.create).not.toHaveBeenCalled();
  });

  it.each([[42n, 99n], [null, null], [null, 99n], [42n, null]])(
    "records and announces a disjoint window bounded by %s and %s", async (after, before) => {
      mocks.upsertNormalizedRssItem.mockResolvedValue({ itemId: "new", created: true, siteTorrentId: before });
      mocks.prisma.rssItem.aggregate.mockResolvedValue({ _max: { siteTorrentId: after } });
      await refresh();
      expectPoll({ outcome: "OK", overlapsPrevious: false });
      expect(mocks.prisma.rssItem.aggregate).toHaveBeenCalledWith({
        where: { feedId: feed.id, id: { notIn: ["new"] }, siteTorrentId: { not: null } },
        _max: { siteTorrentId: true }
      });
      expect(mocks.prisma.feedGap.create).toHaveBeenCalledExactlyOnceWith({
        data: { tenantId: feed.tenantId, feedId: feed.id, afterSiteTorrentId: after,
          beforeSiteTorrentId: before, previousPollAt: previous, windowItemCount: 1 },
        select: { id: true }
      });
      expect(mocks.publishTenantEvent).toHaveBeenNthCalledWith(1, {
        tenantId: feed.tenantId, type: "feed.gap", data: { feedId: feed.id, gapId: "gap-1" }
      });
    }
  );

  it.each([98n, 99n, 100n])("suppresses an ID range with no room for a missed release", async (after) => {
    mocks.prisma.rssItem.aggregate.mockResolvedValue({ _max: { siteTorrentId: after } });
    await refresh();
    expectPoll({ overlapsPrevious: true });
    expect(mocks.prisma.feedGap.create).not.toHaveBeenCalled();
  });

  it.each([true, false])("checks legacy feed history excluding this poll's creations (history %s)", async (hasHistory) => {
    mocks.prisma.rssFeed.findFirst.mockResolvedValue({ ...feed, lastNewItemAt: null });
    mocks.prisma.rssItem.findFirst.mockResolvedValue(hasHistory ? { id: "old" } : null);
    await refresh();
    expect(mocks.prisma.rssItem.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { feedId: feed.id, id: { notIn: ["new"] } }, select: { id: true }
    });
    expectPoll({ overlapsPrevious: hasHistory ? false : null });
    expect(mocks.prisma.feedGap.create).toHaveBeenCalledTimes(hasHistory ? 1 : 0);
    expect(mocks.prisma.rssItem.aggregate).toHaveBeenCalledTimes(hasHistory ? 1 : 0);
  });

  it("ignores repeats of an item first created in this window when checking overlap", async () => {
    const item = { title: "Movie", link: "https://example.invalid/movie.torrent" };
    mocks.parseString.mockResolvedValue({ items: [item, item] });
    mocks.upsertNormalizedRssItem.mockResolvedValueOnce({ itemId: "new", created: true, siteTorrentId: 99n })
      .mockResolvedValueOnce({ itemId: "new", created: false, siteTorrentId: 99n });
    await refresh();
    expectPoll({ overlapsPrevious: false, createdCount: 1, unchangedCount: 1 });
  });

  it("preserves lastNewItemAt when no items are created", async () => {
    mocks.upsertNormalizedRssItem.mockResolvedValue({ itemId: "old", updated: true, siteTorrentId: null });
    await refresh();
    expect(mocks.prisma.rssFeed.update.mock.calls[0][0].data).not.toHaveProperty("lastNewItemAt");
  });

  it("leaves overlap unknown for an entirely skipped window", async () => {
    mocks.parseString.mockResolvedValue({ items: [{}] });
    await refresh();
    expectPoll({ outcome: "OK", itemCount: 0, skippedCount: 1, overlapsPrevious: null });
    expect(mocks.prisma.feedGap.create).not.toHaveBeenCalled();
  });

  it("records the HTTP status for a fetch failure even when the log write fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchFeedXml.mockRejectedValue(new FeedFetchError("HTTP_503", 503));
    mocks.prisma.feedPollLog.create.mockRejectedValue(new Error("write failed"));
    await expect(refresh()).rejects.toThrow("RSS refresh failed: Status code 503");
    expectPoll({ outcome: "FAILED", errorCode: "HTTP_503", httpStatus: 503 });
    expect(log).toHaveBeenCalled();
  });

  it.each(["feedGap", "feedPollLog"] as const)("keeps a successful refresh when %s writing fails", async (model) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.prisma[model].create.mockRejectedValue(new Error("write failed"));
    await expect(refresh()).resolves.toMatchObject({ created: 1 });
    expectPoll({ outcome: "OK", overlapsPrevious: false });
    expect(log).toHaveBeenCalled();
  });
});
