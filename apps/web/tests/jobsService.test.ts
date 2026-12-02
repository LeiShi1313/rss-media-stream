import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/server/config.js";
import { encryptAead } from "../src/server/secrets.js";

const mocks = vi.hoisted(() => ({
  prisma: {
    downloadJob: {
      findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn()
    }
  },
  addTorrent: vi.fn(),
  publishTenantEvent: vi.fn()
}));

vi.mock("../src/server/db.js", () => ({ prisma: mocks.prisma }));

vi.mock("../src/server/downloaders.js", () => ({
  createDownloaderClient: () => ({ addTorrent: mocks.addTorrent })
}));
vi.mock("../src/server/core/events.js", () => ({ publishTenantEvent: mocks.publishTenantEvent }));

const { listDownloadJobs, sendDownloadJob } = await import(
  "../src/server/modules/jobs/jobs.service.js"
);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("download job response serialization", () => {
  it("emits nullable lifecycle fields and ISO timestamps", async () => {
    mocks.prisma.downloadJob.findMany.mockResolvedValue([{
      id: "job-1",
      tenantId: "tenant-1",
      itemId: "item-1",
      subscriptionId: null,
      downloaderId: "downloader-1",
      createdByUserId: "user-1",
      source: "MANUAL",
      status: "QUEUED",
      clientHash: null,
      attemptCount: 0,
      lastAttemptAt: null,
      nextRetryAt: null,
      sentAt: null,
      completedAt: null,
      error: null,
      createdAt: new Date("2026-08-10T12:00:00.000Z"),
      updatedAt: new Date("2026-08-10T13:00:00.000Z"),
      item: {
        id: "item-1",
        rawTitle: "Stand-up.Comedy.S03E01",
        feed: { id: "feed-1", name: "Audience" }
      },
      downloader: { id: "downloader-1", name: "qBittorrent", type: "QBITTORRENT" },
      subscription: null
    }]);

    const jobs = await listDownloadJobs("tenant-1");
    expect(jobs[0]?.createdAt).toBe("2026-08-10T12:00:00.000Z");
    expect(jobs).toEqual([{
      id: "job-1",
      itemId: "item-1",
      subscriptionId: null,
      downloaderId: "downloader-1",
      createdByUserId: "user-1",
      source: "MANUAL",
      status: "QUEUED",
      clientHash: null,
      attemptCount: 0,
      lastAttemptAt: null,
      nextRetryAt: null,
      sentAt: null,
      completedAt: null,
      error: null,
      createdAt: "2026-08-10T12:00:00.000Z",
      updatedAt: "2026-08-10T13:00:00.000Z",
      item: {
        id: "item-1",
        rawTitle: "Stand-up.Comedy.S03E01",
        feed: { id: "feed-1", name: "Audience" }
      },
      downloader: { id: "downloader-1", name: "qBittorrent", type: "QBITTORRENT" },
      subscription: null
    }]);
  });
});

describe("sending a job", () => {
  const torrentUrl = "https://tracker.example/torrent/download/123.privatersskey";
  const config = loadConfig({ DATABASE_URL: "unused" });
  const fetchMock = vi.fn();
  const job = {
    id: "job-1", tenantId: "tenant-1", itemId: "item-1", downloaderId: "downloader-1",
    downloader: {}, item: { id: "item-1", rawTitle: "Release" }, createdAt: new Date(), updatedAt: new Date()
  };

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    mocks.prisma.downloadJob.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.downloadJob.update.mockImplementation(({ data }) => ({ ...job, ...data }));
    mocks.prisma.downloadJob.findFirst.mockResolvedValue(job);
    mocks.addTorrent.mockResolvedValue({ hash: "client-hash" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["plaintext", "legacy"])("fetches a %s torrent URL and sends the bytes", async storage => {
    mocks.prisma.downloadJob.findUnique.mockResolvedValue({
      ...job,
      item: storage === "plaintext"
        ? { torrentUrl, encryptedTorrentUrl: "obsolete" }
        : { torrentUrl: null, encryptedTorrentUrl: encryptAead(torrentUrl) }
    });
    fetchMock.mockResolvedValue(new Response("torrent bytes"));
    await sendDownloadJob(job.id, config);
    expect(fetchMock).toHaveBeenCalledWith(torrentUrl);
    expect(mocks.addTorrent).toHaveBeenCalledWith(Buffer.from("torrent bytes"), expect.any(Object));
    expect(mocks.publishTenantEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "download.sent" }));
    expect(JSON.stringify(mocks.publishTenantEvent.mock.calls)).not.toContain(torrentUrl);
  });

  it("fails a job with no torrent URL", async () => {
    mocks.prisma.downloadJob.findUnique.mockResolvedValue({
      ...job, item: { torrentUrl: null, encryptedTorrentUrl: null }
    });
    await sendDownloadJob(job.id, config);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.prisma.downloadJob.update).toHaveBeenCalledWith({
      where: { id: job.id }, data: { status: "FAILED", error: "Item has no torrent URL" }
    });
  });

  it("keeps a fetch diagnostic containing the torrent URL out of stored errors and events", async () => {
    mocks.prisma.downloadJob.findUnique.mockResolvedValue({ ...job, item: { torrentUrl, encryptedTorrentUrl: null } });
    fetchMock.mockRejectedValue(new Error(`Cannot fetch ${torrentUrl}`));
    await sendDownloadJob(job.id, config);
    expect(mocks.prisma.downloadJob.update).toHaveBeenCalledWith({
      where: { id: job.id }, data: { status: "FAILED", error: "Torrent fetch failed" }
    });
    expect(JSON.stringify(mocks.publishTenantEvent.mock.calls)).not.toContain(torrentUrl);
  });
});
