import { setTimeout as sleep } from "node:timers/promises";

export const FEED_FETCH_TIMEOUT_MS = 20_000;
export const FEED_FETCH_RETRY_DELAYS_MS = [1000, 3000] as const;

class FeedHttpError extends Error {
  constructor(readonly status: number) {
    super(`Status code ${status}`);
  }
}

function decodeFeed(body: ArrayBuffer, contentType: string | null) {
  const headerCharset = contentType?.match(/;\s*charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
  const charset = headerCharset ?? Buffer.from(body, 0, Math.min(200, body.byteLength))
    .toString("latin1")
    .match(/<\?xml\s+[^?]*?\bencoding\s*=\s*["']([^"']+)["']/i)?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder();
  }
  return decoder.decode(body);
}

export async function fetchFeedXml(
  url: string,
  headers: Record<string, string>,
  options: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}
): Promise<string> {
  const request = options.fetch ?? fetch;
  const delay = options.sleep ?? sleep;
  for (let attempt = 0; ; attempt++) {
    try {
      const requestHeaders = new Headers({ "User-Agent": "rss-parser", Accept: "application/rss+xml" });
      for (const [name, value] of Object.entries(headers)) requestHeaders.set(name, value);
      const response = await request(url, {
        headers: requestHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new FeedHttpError(response.status);
      }
      return decodeFeed(await response.arrayBuffer(), response.headers.get("content-type"));
    } catch (error) {
      if (error instanceof FeedHttpError) {
        const retryable = error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
        if (!retryable || attempt === FEED_FETCH_RETRY_DELAYS_MS.length) throw error;
      } else if (attempt === FEED_FETCH_RETRY_DELAYS_MS.length) {
        // Fetch errors can include the private URL, including when reading the body.
        throw new Error("Feed request failed");
      }
    }
    await delay(FEED_FETCH_RETRY_DELAYS_MS[attempt]);
  }
}
