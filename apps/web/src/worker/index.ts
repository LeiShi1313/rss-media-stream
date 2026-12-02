import { redactSecrets } from "@rss-media/shared/redact";
import { loadConfig } from "../server/config.js";
import { prisma } from "../server/db.js";
import { pruneFeedPollLogs } from "../server/modules/feeds/feedPollLog.js";
import { matchParsedReleaseForItem } from "../server/modules/media/releaseMatcher.js";
import { evaluateAutoDownloadsForItem } from "../server/modules/subscriptions/subscriptionAutomation.js";
import { pollDueFeeds } from "./feedWorker.js";
import { backfillMissingRatings } from "./ratingBackfill.js";

const config = loadConfig();

function scheduledLoop(label: string, work: () => Promise<void>) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await work();
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      console.error(`${label} failed`, message);
    } finally {
      running = false;
    }
  };
}

async function enrichRecentUnmatchedItems() {
  const items = await prisma.rssItem.findMany({
    where: {
      parseStatus: "PARSED",
      parsedRelease: {
        is: {
          matches: {
            none: {
              status: { in: ["MATCHED", "UNMATCHED"] },
              invalidatedAt: null
            }
          }
        }
      }
    },
    orderBy: { firstSeenAt: "desc" },
    take: 50,
    select: { id: true, tenantId: true }
  });

  for (const item of items) {
    try {
      const match = await matchParsedReleaseForItem({
        tenantId: item.tenantId,
        itemId: item.id,
        config
      });
      if (match.status === "MATCHED") {
        await evaluateAutoDownloadsForItem({
          tenantId: item.tenantId,
          itemId: item.id,
          config
        });
      }
    } catch (error) {
      const message = redactSecrets(
        error instanceof Error ? error.message : String(error)
      );
      console.error(`Media match failed for ${item.id}`, message);
    }
  }
}

console.log("RSS media worker started");
const pollTick = scheduledLoop("Feed polling", () => pollDueFeeds(config));
const enrichmentTick = scheduledLoop("Media enrichment", async () => {
  await enrichRecentUnmatchedItems();
  await backfillMissingRatings(config);
});

const pruneTick = scheduledLoop("Feed poll log pruning", () => pruneFeedPollLogs(new Date()));

setInterval(pruneTick, 6 * 60 * 60 * 1000);
void pruneTick();
setInterval(pollTick, 30_000);
setInterval(enrichmentTick, Math.max(10, config.pollIntervalSeconds / 5) * 1000);
void pollTick();
void enrichmentTick();
