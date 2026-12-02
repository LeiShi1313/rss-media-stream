import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    feedPollLog: { deleteMany: vi.fn() },
    rssItem: { findMany: vi.fn() },
    rssFeed: {
      findMany: vi.fn(),
      updateMany: vi.fn()
    }
  },
  backfillMissingRatings: vi.fn(),
  refreshFeed: vi.fn()
}));

vi.mock("../src/server/config.js", () => ({ loadConfig: () => ({ pollIntervalSeconds: 60 }) }));
vi.mock("../src/worker/ratingBackfill.js", () => ({ backfillMissingRatings: mocks.backfillMissingRatings }));
vi.mock("../src/server/modules/media/releaseMatcher.js", () => ({ matchParsedReleaseForItem: vi.fn() }));
vi.mock("../src/server/modules/subscriptions/subscriptionAutomation.js", () => ({
  evaluateAutoDownloadsForItem: vi.fn()
}));
vi.mock("../src/server/db.js", () => ({ prisma: mocks.prisma }));
vi.mock("../src/server/modules/feeds/feeds.service.js", () => ({
  refreshFeed: mocks.refreshFeed
}));

const { pollDueFeeds } = await import("../src/worker/feedWorker.js");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.prisma.rssFeed.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("feed worker scheduling", () => {
  it("selects only feeds whose next attempt is due", async () => {
    const now = new Date("2026-08-10T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mocks.prisma.rssFeed.findMany.mockResolvedValue([]);

    await pollDueFeeds({} as never);

    expect(mocks.prisma.rssFeed.findMany).toHaveBeenCalledWith({
      where: {
        enabled: true,
        deletedAt: null,
        encryptedUrl: { not: null },
        OR: [
          { nextAttemptAt: null },
          { nextAttemptAt: { lte: now } }
        ]
      },
      orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
      take: 20,
      select: {
        id: true,
        tenantId: true
      }
    });
  });

  it("refreshes only feeds it claims, with inline enrichment disabled", async () => {
    const now = new Date("2026-08-10T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mocks.prisma.rssFeed.findMany.mockResolvedValue([
      { id: "claimed-elsewhere", tenantId: "tenant-1" },
      { id: "feed-1", tenantId: "tenant-1" }
    ]);
    mocks.prisma.rssFeed.updateMany.mockResolvedValueOnce({ count: 0 });

    await pollDueFeeds({} as never);

    expect(mocks.prisma.rssFeed.updateMany).toHaveBeenCalledWith({
      where: {
        id: "feed-1", tenantId: "tenant-1", enabled: true, deletedAt: null,
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }]
      },
      data: { nextAttemptAt: new Date("2026-08-10T12:05:00.000Z") }
    });
    expect(mocks.refreshFeed).toHaveBeenCalledTimes(1);
    expect(mocks.refreshFeed).toHaveBeenCalledWith(
      "feed-1",
      { tenantId: "tenant-1", actor: "worker" },
      { config: {}, enrichInline: false }
    );
  });

  it("bounds concurrent refreshes to four and finishes every claimed feed", async () => {
    const feeds = Array.from({ length: 6 }, (_, i) => ({ id: `feed-${i}`, tenantId: "tenant-1" }));
    mocks.prisma.rssFeed.findMany.mockResolvedValue(feeds);
    let active = 0;
    let peak = 0;
    const completed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.refreshFeed.mockImplementation(async (id: string) => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      completed.push(id);
      active--;
    });

    const polling = pollDueFeeds({} as never);
    try {
      await vi.waitFor(() => expect(active).toBe(4));
      expect(mocks.prisma.rssFeed.updateMany).toHaveBeenCalledTimes(4);
    } finally {
      release();
      await polling;
    }
    expect(peak).toBe(4);
    expect(completed.sort()).toEqual(feeds.map((feed) => feed.id));
  });

  it("continues polling other feeds after a refresh rejects", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const feeds = Array.from({ length: 6 }, (_, i) => ({ id: `feed-${i}`, tenantId: "tenant-1" }));
    mocks.prisma.rssFeed.findMany.mockResolvedValue(feeds);
    mocks.refreshFeed.mockRejectedValueOnce(new Error("refresh failed?passkey=secret")).mockResolvedValue({});

    await pollDueFeeds({} as never);
    expect(mocks.refreshFeed.mock.calls.map(([id]) => id).sort()).toEqual(feeds.map((feed) => feed.id));
    expect(log).toHaveBeenCalledWith("Feed feed-0 failed", "refresh failed?passkey=[REDACTED]");
  });
});

it("keeps polling every 30 seconds while the startup enrichment pass is still running", async () => {
  vi.useFakeTimers();
  const intervals = vi.spyOn(globalThis, "setInterval");
  vi.spyOn(console, "log").mockImplementation(() => {});
  mocks.prisma.rssFeed.findMany.mockResolvedValue([]);
  let finishEnrichment!: (items: never[]) => void;
  mocks.prisma.rssItem.findMany.mockImplementationOnce(() => new Promise<never[]>((resolve) => {
    finishEnrichment = resolve;
  })).mockResolvedValue([]);

  const now = new Date("2026-12-01T12:00:00Z");
  vi.setSystemTime(now);
  await import("../src/worker/index.js");
  expect(mocks.prisma.feedPollLog.deleteMany).toHaveBeenCalledExactlyOnceWith({
    where: { startedAt: { lt: new Date("2026-11-01T12:00:00Z") } }
  });
  const pruneInterval = intervals.mock.calls.find(([, period]) => period === 6 * 60 * 60 * 1000);
  expect(pruneInterval).toBeDefined();
  expect(mocks.prisma.rssFeed.findMany).toHaveBeenCalledTimes(1);
  expect(mocks.prisma.rssItem.findMany).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.prisma.rssFeed.findMany).toHaveBeenCalledTimes(3);
  expect(mocks.prisma.rssItem.findMany).toHaveBeenCalledTimes(1);
  expect(mocks.backfillMissingRatings).not.toHaveBeenCalled();

  finishEnrichment([]);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(mocks.backfillMissingRatings).toHaveBeenCalledTimes(2);
  expect(mocks.prisma.rssItem.findMany).toHaveBeenCalledTimes(2);
  vi.setSystemTime(new Date("2026-12-01T18:00:00Z"));
  await pruneInterval![0]();
  expect(mocks.prisma.feedPollLog.deleteMany).toHaveBeenLastCalledWith({
    where: { startedAt: { lt: new Date("2026-11-01T18:00:00Z") } }
  });
});
