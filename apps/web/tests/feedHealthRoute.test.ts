import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerErrorHandler } from "../src/server/core/errors.js";
import { registerFeedRoutes } from "../src/server/modules/feeds/feeds.routes.js";

const { findFirst, resolveTenantContext } = vi.hoisted(() => ({
  findFirst: vi.fn(), resolveTenantContext: vi.fn()
}));
vi.mock("../src/server/db.js", () => ({ prisma: { rssFeed: { findFirst } } }));
vi.mock("../src/server/core/context.js", () => ({ resolveTenantContext }));

describe("GET /api/feeds/:feedId/health", () => {
  let app: ReturnType<typeof Fastify>;
  const date = new Date("2026-12-01T12:00:00.000Z");
  const id = 9007199254740993n;

  beforeEach(async () => {
    vi.resetAllMocks();
    app = Fastify();
    registerErrorHandler(app);
    await registerFeedRoutes(app, {} as never);
    resolveTenantContext.mockImplementation(async (request) => {
      request.tenantId = "tenant-1";
      return { membership: { role: "VIEWER" } };
    });
    findFirst.mockImplementation(async ({ where }) => where.tenantId === "tenant-1" ? {
      pollLogs: [{ startedAt: date, minSiteTorrentId: null, maxSiteTorrentId: id }],
      gaps: [{ detectedAt: date, previousPollAt: date, resolvedAt: null, afterSiteTorrentId: id, beforeSiteTorrentId: null }]
    } : null);
  });

  afterEach(async () => { await app.close(); });

  it("allows a viewer to read the latest 50 polls and gaps with lossless JSON fields", async () => {
    const response = await app.inject({ url: "/api/feeds/feed-1/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      polls: [{ startedAt: date.toISOString(), minSiteTorrentId: null, maxSiteTorrentId: id.toString() }],
      gaps: [{ detectedAt: date.toISOString(), previousPollAt: date.toISOString(), resolvedAt: null,
        afterSiteTorrentId: id.toString(), beforeSiteTorrentId: null }]
    });
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: "feed-1", tenantId: "tenant-1", deletedAt: null },
      select: {
        pollLogs: { take: 50, orderBy: { startedAt: "desc" } },
        gaps: { take: 50, orderBy: { detectedAt: "desc" } }
      }
    });
  });

  it("returns 404 for the same feed ID from another tenant", async () => {
    resolveTenantContext.mockImplementation(async (request) => {
      request.tenantId = "other";
      return { membership: { role: "VIEWER" } };
    });
    const response = await app.inject({ url: "/api/feeds/feed-1/health" });
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe("NOT_FOUND");
  });
});
