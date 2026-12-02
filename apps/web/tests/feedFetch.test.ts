import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFeedXml } from "../src/server/modules/feeds/feedFetch.js";

const url = "https://tracker.invalid/private-passkey/rss";

afterEach(() => vi.restoreAllMocks());

describe("fetchFeedXml", () => {
  it("fetches UTF-8 XML with the tracker-compatible headers and follows redirects", async () => {
    const xml = "<rss>中文</rss>";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(xml));
    await expect(fetchFeedXml(url, {}, { fetch })).resolves.toBe(xml);
    const [calledUrl, init] = fetch.mock.calls[0];
    expect(calledUrl).toBe(url);
    expect(init?.redirect).toBe("follow");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      "user-agent": "rss-parser", accept: "application/rss+xml"
    });
  });

  it("applies per-feed headers case-insensitively", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(""));
    await fetchFeedXml(url, { "user-agent": "Tracker Agent", Cookie: "session=example" }, { fetch });
    expect(Object.fromEntries(new Headers(fetch.mock.calls[0][1]?.headers))).toEqual({
      "user-agent": "Tracker Agent", accept: "application/rss+xml", cookie: "session=example"
    });
  });

  it.each([
    ['application/rss+xml; charset="gbk"', "utf-8"],
    ["application/rss+xml", "gbk"]
  ])("decodes GBK with Content-Type %s and XML declaration %s", async (type, encoding) => {
    const prefix = `<?xml version="1.0" encoding="${encoding}"?><rss>`;
    const body = Buffer.concat([Buffer.from(prefix), Buffer.from([0xd6, 0xd0]), Buffer.from("</rss>")]);
    const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": type } }));
    await expect(fetchFeedXml(url, {}, { fetch })).resolves.toBe(`${prefix}中</rss>`);
  });

  it("falls back to UTF-8 for an unsupported encoding label", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("中文", {
      headers: { "Content-Type": "text/xml; charset=unknown" }
    }));
    await expect(fetchFeedXml(url, {}, { fetch })).resolves.toBe("中文");
  });

  it.each([408, 429, 503])("retries HTTP %i twice before succeeding", async (status) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response("<rss/>"));
    const sleep = vi.fn();
    await expect(fetchFeedXml(url, {}, { fetch, sleep })).resolves.toBe("<rss/>");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [3000]]);
  });

  it("throws the status immediately for a 404", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    const sleep = vi.fn();
    await expect(fetchFeedXml(url, {}, { fetch, sleep })).rejects.toMatchObject({
      message: "Status code 404", status: 404
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops after three network errors without exposing the private URL", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error(`Network error at ${url}`));
    const sleep = vi.fn();
    await expect(fetchFeedXml(url, {}, { fetch, sleep })).rejects.toThrow(/^Feed request failed$/);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [3000]]);
  });

  it("retries when the timeout fires during the body read", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const controller = new AbortController();
    timeout.mockReturnValueOnce(controller.signal);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async (_url, init) => {
      const response = new Response();
      vi.spyOn(response, "arrayBuffer").mockImplementation(async () => {
        controller.abort(new DOMException("Timed out", "TimeoutError"));
        init!.signal!.throwIfAborted();
        return new ArrayBuffer(0);
      });
      return response;
    }).mockResolvedValueOnce(new Response("<rss/>"));
    const sleep = vi.fn();
    await expect(fetchFeedXml(url, {}, { fetch, sleep })).resolves.toBe("<rss/>");
    expect(timeout.mock.calls).toEqual([[20_000], [20_000]]);
    expect(sleep.mock.calls).toEqual([[1000]]);
  });
});
