import { describe, expect, it } from "vitest";
import { itemSourceUrl, itemTorrentUrl } from "../src/server/modules/items/itemUrls.js";
import { encryptAead } from "../src/server/secrets.js";

describe("item URL readers", () => {
  it("reads plaintext before inspecting legacy ciphertext", () => {
    expect(itemTorrentUrl({ torrentUrl: "new torrent", encryptedTorrentUrl: "obsolete" })).toBe("new torrent");
    expect(itemSourceUrl({ sourceUrl: "new source", encryptedSourceUrl: "obsolete" })).toBe("new source");
  });

  it("decrypts legacy URLs", () => {
    expect(itemTorrentUrl({ torrentUrl: null, encryptedTorrentUrl: encryptAead("torrent") })).toBe("torrent");
    expect(itemSourceUrl({ sourceUrl: null, encryptedSourceUrl: encryptAead("source") })).toBe("source");
  });

  it("returns null when both columns are null", () => {
    expect(itemTorrentUrl({ torrentUrl: null, encryptedTorrentUrl: null })).toBeNull();
    expect(itemSourceUrl({ sourceUrl: null, encryptedSourceUrl: null })).toBeNull();
  });
});
