import { describe, expect, it } from "vitest";
import {
  extractRssDownloadSizeBytes,
  extractRssDownloadUrl,
  extractInfoHash,
  extractRssSourceUrl,
  extractRssTorrentUrl,
  extractSiteTorrentId,
  isLikelyTorrentDownloadUrl,
  normalizeInfoHash,
  parseHumanSizeBytes,
  parsePositiveBigInt,
  parseRssDate
} from "../src/rss.js";

describe("RSS item utilities", () => {
  it("prefers torrent enclosures over detail page links", () => {
    const item = {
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
      ]
    };

    expect(extractRssTorrentUrl(item)).toBe("https://tracker.example/download.php?id=10&passkey=secret");
    expect(extractRssSourceUrl(item, "https://tracker.example/download.php?id=10&passkey=secret")).toBe(
      "https://tracker.example/details.php?id=10"
    );
  });

  it("extracts strict download URLs without treating detail pages as torrents", () => {
    expect(extractRssDownloadUrl({
      link: "https://tracker.example/details.php?id=10",
      links: [
        {
          rel: "alternate",
          type: "text/html",
          href: "https://tracker.example/details.php?id=10"
        }
      ]
    })).toBeUndefined();

    expect(extractRssDownloadUrl({
      link: "https://tracker.example/download.php?id=11&source=rss"
    })).toBe("https://tracker.example/download.php?id=11&source=rss");

    expect(extractRssDownloadUrl({
      link: "https://passthepopcorn.example/torrents.php?action=download&id=12"
    })).toBe("https://passthepopcorn.example/torrents.php?action=download&id=12");

    expect(isLikelyTorrentDownloadUrl("https://tracker.example/file.torrent?passkey=secret")).toBe(true);
    expect(isLikelyTorrentDownloadUrl("https://passthepopcorn.example/torrents.php?action=download&id=13")).toBe(true);
    expect(isLikelyTorrentDownloadUrl("https://tracker.example/details.php?id=12")).toBe(false);
  });

  it("extracts download size from matching RSS enclosure links", () => {
    const downloadUrl = "https://tracker.example/download.php?id=10&passkey=secret";
    expect(extractRssDownloadSizeBytes({
      links: [
        {
          rel: "enclosure",
          type: "application/x-bittorrent",
          href: downloadUrl,
          length: "12345"
        }
      ]
    }, downloadUrl)).toBe(12345n);
  });

  it("trusts typed torrent enclosures even when the URL path is tracker-specific", () => {
    const downloadUrl = "https://totheglory.example/rssdd.php?par=abc&ssl=yes";
    const item = {
      link: "https://totheglory.example/details.php?id=539098",
      links: [
        {
          rel: "alternate",
          type: "text/html",
          href: "https://totheglory.example/details.php?id=539098"
        },
        {
          rel: "enclosure",
          type: "application/x-bittorrent",
          href: downloadUrl,
          length: "34318629898"
        }
      ]
    };

    expect(extractRssDownloadUrl(item)).toBe(downloadUrl);
    expect(extractRssDownloadSizeBytes(item, downloadUrl)).toBe(34318629898n);
  });

  it("falls back to magnet, link, and URL-like guid for torrent URLs", () => {
    expect(extractRssTorrentUrl({ torrentMagnetUri: "magnet:?xt=urn:btih:ABCDEF" })).toBe(
      "magnet:?xt=urn:btih:ABCDEF"
    );
    expect(extractRssTorrentUrl({ link: "https://tracker.example/download.php?id=11" })).toBe(
      "https://tracker.example/download.php?id=11"
    );
    expect(extractRssTorrentUrl({ guid: "https://tracker.example/download.php?id=12" })).toBe(
      "https://tracker.example/download.php?id=12"
    );
  });

  it("normalizes info hashes from magnets and raw values", () => {
    expect(extractInfoHash("magnet:?xt=urn:btih:ABCDEF1234567890ABCDEF1234567890ABCDEF12")).toBe(
      "ABCDEF1234567890ABCDEF1234567890ABCDEF12"
    );
    expect(normalizeInfoHash("ABCDEF1234567890ABCDEF1234567890ABCDEF12")).toBe(
      "abcdef1234567890abcdef1234567890abcdef12"
    );
    expect(normalizeInfoHash("not-a-hash")).toBeUndefined();
  });

  it("parses dates and sizes without accepting invalid values", () => {
    expect(parseRssDate("2026-06-24T10:00:00Z")?.toISOString()).toBe("2026-06-24T10:00:00.000Z");
    expect(parseRssDate("not a date")).toBeUndefined();

    expect(parsePositiveBigInt("123")).toBe(123n);
    expect(parsePositiveBigInt("0")).toBeUndefined();
    expect(parsePositiveBigInt("12.5")).toBeUndefined();

    expect(parseHumanSizeBytes("1.5 GB")).toBe(1610612736n);
    expect(parseHumanSizeBytes("422.63 MB")).toBe(443159674n);
    expect(parseHumanSizeBytes("unknown")).toBeUndefined();
  });
});

describe("extractSiteTorrentId", () => {
  it.each([
    ["https://pt.btschool.club/download.php?id=123&passkey=k", "https://pt.btschool.club/details.php?id=99"],
    ["https://hdsky.me/download.php?id=123&passkey=k&sign=s", "https://hdsky.me/details.php?id=99"],
    ["https://hdsky.me/download.php?id=123&t=1700000000&sign=s", "https://hdsky.me/details.php?id=99"],
    ["https://hdhome.org/download.php?id=123&downhash=h", "https://hdhome.org/details.php?id=99"],
    ["https://ptsbao.club/download.php?downhash=h", "https://ptsbao.club/details.php?id=123"],
    ["https://totheglory.im/rssdd.php?par=p&ssl=yes", "https://totheglory.im/details.php?id=123"],
    ["https://pterclub.net/download.php?id=123&passkey=k", "https://pterclub.net/detailsgame.php?id=99"],
    ["https://tjupt.org/download.php?id=123&passkey=k", "https://tjupt.org/details.php?id=99&hit=1"],
    ["https://hdbits.org/download.php?id=123&passkey=k&source=rss", "https://www.imdb.com/title/tt1234567/"],
    ["https://blutopia.cc/torrent/download/123.abcdef0123", "https://anon.to/?http://www.imdb.com/title/tt1234567"],
    ["https://rss.m-team.cc/api/rss/dlv2?sign=s&t=1700000000&tid=123&uid=42", "https://kp.m-team.cc/detail/99"],
    ["https://passthepopcorn.me/torrents.php?action=download&authkey=k&torrent_pass=p&id=123", "https://passthepopcorn.me/torrents.php?id=99"],
    ["https://passthepopcorn.me/torrents.php?action=download&authkey=k&id=123", "http://www.imdb.com/title/tt1234567/"],
    ["https://unit.example/torrents/download/123", null],
    ["https://unit.example/torrents/download/123/file", null],
    ["https://tracker.example/download.php?id=123&tid=9", null],
    ["invalid", "https://kp.m-team.cc/detail/123"],
    [null, "https://unit.example/torrents/123/"],
    [null, "https://pterclub.net/detailsgame.php?id=123&source=browse"]
  ])("extracts 123 from torrent %s and source %s", (torrent, source) => {
    expect(extractSiteTorrentId(torrent, source)).toBe(123n);
  });

  it.each([
    ["magnet:?xt=urn:btih:abcdef&tid=3", null],
    ["not a URL", null],
    ["https://tracker.example/download.php?id=12abc", null],
    ["https://tracker.example/download.php?id=0", null],
    ["https://tracker.example/download.php?id=1234567890123456789", null],
    ["https://unit.example/torrent/download/123abc", null],
    ["https://rss.m-team.cc/api/rss/dlv2?t=1700000000&uid=42", null],
    [null, "https://passthepopcorn.me/torrents.php?id=5"]
  ])("finds no torrent ID in %s or %s", (torrent, source) => {
    expect(extractSiteTorrentId(torrent, source)).toBeUndefined();
  });

  it("keeps all 18 digits of a large ID", () => {
    expect(extractSiteTorrentId(null, "https://unit.example/torrents/999999999999999999")).toBe(999999999999999999n);
  });
});
