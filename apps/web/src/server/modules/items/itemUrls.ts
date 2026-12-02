import { decryptAead } from "../../secrets.js";

export function itemTorrentUrl(item: {
  torrentUrl: string | null;
  encryptedTorrentUrl: string | null;
}): string | null {
  return item.torrentUrl ?? (item.encryptedTorrentUrl === null ? null : decryptAead(item.encryptedTorrentUrl));
}

export function itemSourceUrl(item: {
  sourceUrl: string | null;
  encryptedSourceUrl: string | null;
}): string | null {
  return item.sourceUrl ?? (item.encryptedSourceUrl === null ? null : decryptAead(item.encryptedSourceUrl));
}
