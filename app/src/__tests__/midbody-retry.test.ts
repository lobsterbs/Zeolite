import { describe, expect, it } from "vitest";
import { boundedBodyWithMidbodyRetry, midbodyBackoffMsFor } from "../request";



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
    expect(a).toBeGreaterThanOrEqual(500);
    expect(a).toBeLessThan(1000);
    expect(b).toBeGreaterThanOrEqual(500);
    expect(b).toBeLessThan(1000);
    expect(a).not.toBe(b);
  });
});
