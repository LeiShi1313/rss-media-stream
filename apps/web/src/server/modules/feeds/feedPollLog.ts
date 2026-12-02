import type { FeedPollLog, RssFeed } from "@prisma/client";
import { publishTenantEvent } from "../../core/events.js";
import { notFound } from "../../core/errors.js";
import { prisma } from "../../db.js";

type PolledFeed = Pick<RssFeed, "id" | "tenantId" | "lastPolledAt" | "lastNewItemAt">;
export type PollWindow = Pick<FeedPollLog, "startedAt" | "errorCode" | "httpStatus" | "minSiteTorrentId" | "maxSiteTorrentId"> & {
  outcome: "OK" | "EMPTY" | "PARTIAL" | "FAILED";
  createdIds: Set<string>;
  containsPreviousItem: boolean;
};

async function recordWindowOverlap(feed: PolledFeed, poll: PollWindow, itemCount: number) {
  if (poll.outcome === "FAILED" || !itemCount) return null;

  const previousItems = { feedId: feed.id, id: { notIn: [...poll.createdIds] } };
  if (feed.lastNewItemAt === null) {
    const existing = await prisma.rssItem.findFirst({ where: previousItems, select: { id: true } });
    if (!existing) return null;
  }
  if (poll.containsPreviousItem) return true;

  const { _max } = await prisma.rssItem.aggregate({
    where: { ...previousItems, siteTorrentId: { not: null } },
    _max: { siteTorrentId: true }
  });
  const after = _max.siteTorrentId;
  const before = poll.minSiteTorrentId;
  if (after !== null && before !== null && before <= after + 1n) return true;

  try {
    const gap = await prisma.feedGap.create({
      data: {
        feedId: feed.id, tenantId: feed.tenantId, previousPollAt: feed.lastPolledAt,
        afterSiteTorrentId: after, beforeSiteTorrentId: before, windowItemCount: itemCount
      },
      select: { id: true }
    });
    console.warn(`Feed gap detected for ${feed.id} (after ${after}, before ${before})`);
    publishTenantEvent({ tenantId: feed.tenantId, type: "feed.gap", data: { feedId: feed.id, gapId: gap.id } });
  } catch {
    console.error(`Failed to record or publish gap for feed ${feed.id}`);
  }
  return false;
}

export async function recordFeedPoll(
  feed: PolledFeed,
  poll: PollWindow,
  counts: { created: number; updated: number; unchanged: number; skipped: number; failed: number }
) {
  const itemCount = counts.created + counts.updated + counts.unchanged;
  const durationMs = Date.now() - poll.startedAt.getTime();
  let overlapsPrevious: boolean | null = null;
  try {
    overlapsPrevious = await recordWindowOverlap(feed, poll, itemCount);
  } catch {
    console.error(`Failed to check window overlap for feed ${feed.id}`);
  }

  try {
    await prisma.feedPollLog.create({
      data: {
        feedId: feed.id, tenantId: feed.tenantId, startedAt: poll.startedAt, durationMs,
        outcome: poll.outcome, errorCode: poll.errorCode, httpStatus: poll.httpStatus, itemCount,
        createdCount: counts.created, updatedCount: counts.updated, unchangedCount: counts.unchanged,
        skippedCount: counts.skipped, failedCount: counts.failed, overlapsPrevious,
        minSiteTorrentId: poll.minSiteTorrentId, maxSiteTorrentId: poll.maxSiteTorrentId
      }
    });
  } catch {
    console.error(`Failed to write poll log for feed ${feed.id}`);
  }
}

export async function getFeedHealth(tenantId: string, feedId: string) {
  const feed = await prisma.rssFeed.findFirst({
    where: { id: feedId, tenantId, deletedAt: null },
    select: {
      pollLogs: { take: 50, orderBy: { startedAt: "desc" } },
      gaps: { take: 50, orderBy: { detectedAt: "desc" } }
    }
  });
  if (!feed) throw notFound("Feed");
  return {
    polls: feed.pollLogs.map(poll => ({
      ...poll,
      startedAt: poll.startedAt.toISOString(),
      minSiteTorrentId: poll.minSiteTorrentId?.toString() ?? null,
      maxSiteTorrentId: poll.maxSiteTorrentId?.toString() ?? null
    })),
    gaps: feed.gaps.map(gap => ({
      ...gap,
      detectedAt: gap.detectedAt.toISOString(),
      previousPollAt: gap.previousPollAt?.toISOString() ?? null,
      resolvedAt: gap.resolvedAt?.toISOString() ?? null,
      afterSiteTorrentId: gap.afterSiteTorrentId?.toString() ?? null,
      beforeSiteTorrentId: gap.beforeSiteTorrentId?.toString() ?? null
    }))
  };
}

export async function pruneFeedPollLogs(now: Date) {
  await prisma.feedPollLog.deleteMany({
    where: { startedAt: { lt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) } }
  });
}
