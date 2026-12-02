import { screen } from "@testing-library/react";
import type { FeedDto } from "@rss-media/shared/apiContracts";
import { describe, expect, it, vi } from "vitest";
import { RssPage } from "../../src/client/pages/rss.js";
import { renderWithUser } from "./render.js";

const feed: FeedDto = {
  id: "feed-1", name: "Movies", enabled: true, urlPreview: null, hasRequestHeaders: false,
  pollIntervalSeconds: 600, lastPolledAt: null, lastNewItemAt: null, deletedAt: null,
  lastError: null, consecutiveFailures: 0, openGapCount: 0, itemCount: 0
};

describe("RSS feed row health", () => {
  it("shows consecutive failures, open gaps and the age of the newest item", () => {
    const lastNewItemAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    renderWithUser(<RssPage busy={false} runAction={vi.fn()} feeds={[{
      ...feed, lastNewItemAt, consecutiveFailures: 3, lastError: "Status code 503", openGapCount: 2
    }]} />);
    expect(screen.getByText("3 failures · Status code 503")).toBeVisible();
    expect(screen.getByTitle("Releases may have been missed between polls.")).toHaveTextContent("2 open gaps");
    expect(screen.getByText("Last new item 5 minutes ago")).toBeVisible();
  });

  it("shows a dash for unknown recency and omits warnings on healthy rows", () => {
    renderWithUser(<RssPage busy={false} runAction={vi.fn()} feeds={[feed]} />);
    expect(screen.getByText("Last new item —")).toBeVisible();
    expect(screen.queryByText(/failure/i)).toBeNull();
    expect(screen.queryByText(/open gap/i)).toBeNull();
  });
});
