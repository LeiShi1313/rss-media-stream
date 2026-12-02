import { redactSecrets } from "@rss-media/shared/redact";
import type { AppConfig } from "../server/config.js";
import { prisma } from "../server/db.js";
import { refreshFeed } from "../server/modules/feeds/feeds.service.js";

export const FEED_CLAIM_LEASE_MS = 5 * 60_000;
export const FEED_POLL_CONCURRENCY = 4;

export async function pollDueFeeds(config: AppConfig) {
  const now = new Date();
  const feeds = await prisma.rssFeed.findMany({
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

  const pending = feeds.values();
  async function run() {
    for (const feed of pending) {
      try {
        const claimed = await prisma.rssFeed.updateMany({
          where: {
            id: feed.id,
            tenantId: feed.tenantId,
            enabled: true,
            deletedAt: null,
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }]
          },
          data: { nextAttemptAt: new Date(Date.now() + FEED_CLAIM_LEASE_MS) }
        });
        if (claimed.count !== 1) continue;
        await refreshFeed(feed.id, { tenantId: feed.tenantId, actor: "worker" }, {
          config,
          enrichInline: false
        });
      } catch (error) {
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error)
        );
        console.error(`Feed ${feed.id} failed`, message);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(feeds.length, FEED_POLL_CONCURRENCY) }, run));
}
