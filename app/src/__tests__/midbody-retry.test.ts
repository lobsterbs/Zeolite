import { describe, expect, it } from "vitest";
import { boundedBodyWithMidbodyRetry, midbodyBackoffMsFor } from "../request";

/* Tiktok-class load-burst cuts (2026-11-30 report + w711 probe runs on
   the live beta): while many large subresource bodies ride the one wisp
   transport socket, an upstream transfer can be cut mid-body (libcurl
   error 18, CURLE_PARTIAL_FILE). Probe evidence: seven of tiktok's
   largest bundles (368-733 KB) failed that way on first load, and the
   identical URLs refetched from the same pane answered 200 in 100-350ms,
   twice per file. The buffered rewrite seams had served nothing yet, so
   one bounded refetch of the resolved final hop recovers the load
   instead of an honest 502 that costs the page whole component bundles. */

const CUT = new TypeError("upstream transport error 18 mid-body");

const respOf = (s: string, status = 200): Response =>
  new Response(new TextEncoder().encode(s), { status });

const cutResp = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("part"));
        c.error(CUT);
      },
    }),
    { status: 200 },
  );

describe("boundedBodyWithMidbodyRetry (mid-body cut class)", () => {
  it("serves the first read when the body arrives intact (no refetch)", async () => {
    let refetched = 0;
    const out = await boundedBodyWithMidbodyRetry(
      respOf("intact"),
      async () => {
        refetched++;
        return respOf("must-not-serve");
      },
      "zl-test-1",
      "https://cdn.example.test/a.js",
      0,
    );
    expect(refetched).toBe(0);
    expect(out.over).toBe(false);
    if (out.over) throw new Error("unreachable");
    expect(new TextDecoder().decode(out.bytes)).toBe("intact");
  });

  it("recovers a cut body by refetching the final hop once", async () => {
    let refetched = 0;
    const out = await boundedBodyWithMidbodyRetry(
      cutResp(),
      async () => {
        refetched++;
        return respOf("recovered");
      },
      "zl-test-2",
      "https://cdn.example.test/a.js",
      0,
    );
    expect(refetched).toBe(1);
    expect(out.over).toBe(false);
    if (out.over) throw new Error("unreachable");
    expect(new TextDecoder().decode(out.bytes)).toBe("recovered");
  });

  it("keeps the original honest error when the retry transport fails", async () => {
    let refetched = 0;
    await expect(
      boundedBodyWithMidbodyRetry(
        cutResp(),
        async () => {
          refetched++;
          throw new TypeError("websocket did not open");
        },
        "zl-test-3",
        "https://cdn.example.test/a.js",
        0,
      ),
    ).rejects.toThrowError("mid-body");
    expect(refetched).toBe(1);
  });

  it("serves nothing from a retry that answers a different status", async () => {
    await expect(
      boundedBodyWithMidbodyRetry(
        cutResp(),
        async () => respOf("forbidden", 403),
        "zl-test-4",
        "https://cdn.example.test/a.js",
        0,
      ),
    ).rejects.toThrowError("mid-body");
  });

  it("keeps the original error when the retry body is cut too", async () => {
    await expect(
      boundedBodyWithMidbodyRetry(
        cutResp(),
        async () => cutResp(),
        "zl-test-5",
        "https://cdn.example.test/a.js",
        0,
      ),
    ).rejects.toThrowError("mid-body");
  });

  it("spreads sibling retries over the jitter window, deterministically per trace", () => {
    const a = midbodyBackoffMsFor("zl-tmx3swspi-su");
    const b = midbodyBackoffMsFor("zl-tmx3swsru-sv");
    expect(a).toBe(midbodyBackoffMsFor("zl-tmx3swspi-su"));
    expect(a).toBeGreaterThanOrEqual(2000);
    expect(a).toBeLessThan(4000);
    expect(b).toBeGreaterThanOrEqual(2000);
    expect(b).toBeLessThan(4000);
    expect(a).not.toBe(b);
  });
});
