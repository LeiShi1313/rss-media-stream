import { setTimeout as sleep } from "node:timers/promises";

export const FEED_FETCH_TIMEOUT_MS = 20_000;
export const FEED_FETCH_RETRY_DELAYS_MS = [1000, 3000] as const;

export class FeedFetchError extends Error {
  constructor(readonly code: string, readonly httpStatus?: number) {
    super(httpStatus === undefined ? `Feed request failed (${code})` : `Status code ${httpStatus}`);
  }
}

function networkErrorCode(error: unknown) {
  if (!error || typeof error !== "object") return "NETWORK";
  if ("name" in error && (error.name === "TimeoutError" || error.name === "AbortError")) return "TIMEOUT";
  const cause = "cause" in error ? error.cause : null;
  const causeCode = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const code = causeCode ?? ("code" in error ? error.code : undefined);
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,39}$/.test(code) ? code : "NETWORK";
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
        throw new FeedFetchError(`HTTP_${response.status}`, response.status);
      }
      return decodeFeed(await response.arrayBuffer(), response.headers.get("content-type"));
    } catch (error) {
      if (error instanceof FeedFetchError && error.httpStatus !== undefined) {
        const retryable = error.httpStatus === 408 || error.httpStatus === 429 || (error.httpStatus >= 500 && error.httpStatus < 600);
        if (!retryable || attempt === FEED_FETCH_RETRY_DELAYS_MS.length) throw error;
      } else if (attempt === FEED_FETCH_RETRY_DELAYS_MS.length) {
        // Fetch errors can include the private URL, including when reading the body.
        throw new FeedFetchError(networkErrorCode(error));
      }
    }
    await delay(FEED_FETCH_RETRY_DELAYS_MS[attempt]);
  }
}
