import { describe, expect, it } from "vitest";
import { contentLengthHeader, emptyBodyLengthHeader, libcurlRequest, orderWireHeaders } from "../libcurl-transport-vendored";

/* #736 red-proof: an empty-body POST/PUT/PATCH/DELETE through the
   libcurl/wisp transport left the wire without Content-Length (the fork
   arms CURLOPT_CUSTOMREQUEST + CURLOPT_POSTFIELDS only for non-empty
   bodies), and length-requiring origins (Microsoft/IIS-class) answer
   411. The header pair is appended only when it is missing and the
   upload seam is not armed. */

describe("emptyBodyLengthHeader (#736)", () => {
  const CL: [string, string] = ["content-length", "0"];

  it("adds content-length: 0 for every null or zero-length body", () => {
    expect(emptyBodyLengthHeader("POST", [], null, false)).toEqual(CL);
    expect(emptyBodyLengthHeader("POST", [], new ArrayBuffer(0), false)).toEqual(CL);
    expect(emptyBodyLengthHeader("POST", [], "", false)).toEqual(CL);
    expect(emptyBodyLengthHeader("POST", [], new Blob([]), false)).toEqual(CL);
    expect(emptyBodyLengthHeader("POST", [], new Uint8Array(0), false)).toEqual(CL);
    expect(emptyBodyLengthHeader("POST", [], new URLSearchParams(""), false)).toEqual(CL);
  });

  it("covers PUT, PATCH and DELETE, any casing", () => {
    expect(emptyBodyLengthHeader("put", [], null, false)).toEqual(CL);
    expect(emptyBodyLengthHeader("PATCH", [], null, false)).toEqual(CL);
    expect(emptyBodyLengthHeader("delete", [], null, false)).toEqual(CL);
  });

  it("leaves body-less methods alone", () => {
    for (const m of ["GET", "HEAD", "OPTIONS", "TRACE"]) {
      expect(emptyBodyLengthHeader(m, [], null, false)).toBeNull();
    }
  });

  it("does not touch non-empty bodies (POSTFIELDSIZE frames those)", () => {
    expect(emptyBodyLengthHeader("POST", [], new ArrayBuffer(8), false)).toBeNull();
    expect(emptyBodyLengthHeader("POST", [], new Uint8Array([1, 2]), false)).toBeNull();
    expect(emptyBodyLengthHeader("POST", [], "x", false)).toBeNull();
    expect(emptyBodyLengthHeader("POST", [], new Blob([new Uint8Array(4)]), false)).toBeNull();
    expect(emptyBodyLengthHeader("POST", [], new URLSearchParams("a=b"), false)).toBeNull();
  });

  it("respects an existing content-length header", () => {
    expect(emptyBodyLengthHeader("POST", [["Content-Length", "5"]], null, false)).toBeNull();
    expect(emptyBodyLengthHeader("POST", [["content-length", "0"]], null, false)).toBeNull();
  });

  it("skips when the upload seam is armed (INFILESIZE frames Blob bodies)", () => {
    expect(emptyBodyLengthHeader("POST", [], new Blob([]), true)).toBeNull();
  });

  it("skips stream bodies (the bundle materializes them)", () => {
    const s = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    expect(emptyBodyLengthHeader("POST", [], s, false)).toBeNull();
  });
});

describe("libcurlRequest wire headers (#736)", () => {
  function fakeClient(seen: { headers: Array<[string, string]> | null }) {
    return {
      request: async (
        _u: URL,
        _m: string,
        _b: unknown,
        headers: Array<[string, string]>,
      ) => {
        seen.headers = headers;
        return { body: null, headers: [], status: 200, statusText: "OK" };
      },
    };
  }

  it("appends content-length: 0 to the wire headers of an empty POST", async () => {
    const seen: { headers: Array<[string, string]> | null } = { headers: null };
    await libcurlRequest(
      fakeClient(seen) as never,
      new URL("https://up.example/x"),
      "POST",
      null,
      [["accept", "*/*"]],
      undefined,
    );
    expect(seen.headers).toEqual([["accept", "*/*"], ["content-length", "0"]]);
  });

  it("leaves a GET untouched", async () => {
    const seen: { headers: Array<[string, string]> | null } = { headers: null };
    await libcurlRequest(
      fakeClient(seen) as never,
      new URL("https://up.example/x"),
      "GET",
      null,
      [["accept", "*/*"]],
      undefined,
    );
    expect(seen.headers).toEqual([["accept", "*/*"]]);
  });

  it("does not duplicate an existing content-length", async () => {
    const seen: { headers: Array<[string, string]> | null } = { headers: null };
    await libcurlRequest(
      fakeClient(seen) as never,
      new URL("https://up.example/x"),
      "POST",
      null,
      [["content-length", "0"]],
      undefined,
    );
    expect(seen.headers).toEqual([["content-length", "0"]]);
  });
});

describe("contentLengthHeader wave-4 (known-length bodies)", () => {
  it("frames non-empty known bodies with their byte length", () => {
    expect(contentLengthHeader("POST", [], "f.req=abc", false)).toEqual(["content-length", "9"]);
    expect(contentLengthHeader("POST", [], new ArrayBuffer(8), false)).toEqual(["content-length", "8"]);
    expect(contentLengthHeader("POST", [], new Uint8Array([1, 2]), false)).toEqual(["content-length", "2"]);
    expect(contentLengthHeader("POST", [], new Blob([new Uint8Array(4)]), false)).toEqual(["content-length", "4"]);
    expect(contentLengthHeader("POST", [], new URLSearchParams("a=b"), false)).toEqual(["content-length", "3"]);
  });

  it("measures strings as UTF-8 bytes, not code units", () => {
    expect(contentLengthHeader("POST", [], "é", false)).toEqual(["content-length", "2"]);
  });

  it("still covers zero-length and null bodies", () => {
    expect(contentLengthHeader("POST", [], null, false)).toEqual(["content-length", "0"]);
    expect(contentLengthHeader("POST", [], "", false)).toEqual(["content-length", "0"]);
  });

  it("leaves body-less methods, existing headers, armed uploads and streams alone", () => {
    expect(contentLengthHeader("GET", [], "x", false)).toBeNull();
    expect(contentLengthHeader("POST", [["content-length", "5"]], "x", false)).toBeNull();
    expect(contentLengthHeader("POST", [], new Blob([new Uint8Array(4)]), true)).toBeNull();
    const s = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(3)); c.close(); } });
    expect(contentLengthHeader("POST", [], s, false)).toBeNull();
  });
});

describe("orderWireHeaders (Chrome-like wire order)", () => {
  it("emits pseudo-headers first, then the canonical order, unknowns last in arrival order", () => {
    const out = orderWireHeaders([
      ["x-goog-ext-1", "a"],
      ["user-agent", "UA"],
      ["sec-ch-ua", '"Chromium";v="159"'],
      [":path", "/x"],
      ["referer", "https://a.example/"],
      ["accept", "*/*"],
      ["priority", "u=1, i"],
      ["cookie", "k=v"],
      ["accept-encoding", "br, gzip, deflate"],
      [":method", "POST"],
      ["x-same-domain", "1"],
    ]);
    expect(out.map(([k]) => k)).toEqual([
      ":path",
      ":method",
      "accept",
      "accept-encoding",
      "cookie",
      "priority",
      "referer",
      "sec-ch-ua",
      "user-agent",
      "x-goog-ext-1",
      "x-same-domain",
    ]);
  });

  it("is stable for equal-rank names and case-insensitive", () => {
    const out = orderWireHeaders([
      ["X-Custom", "1"],
      ["Content-Type", "text/plain"],
      ["x-other", "2"],
    ]);
    expect(out.map(([k]) => k)).toEqual(["Content-Type", "X-Custom", "x-other"]);
  });
});

describe("libcurlRequest wave-4 wire shape", () => {
  function fakeClient(seen: { headers: Array<[string, string]> | null }) {
    return {
      request: async (
        _u: URL,
        _m: string,
        _b: unknown,
        headers: Array<[string, string]>,
      ) => {
        seen.headers = headers;
        return { body: null, headers: [], status: 200, statusText: "OK" };
      },
    };
  }

  it("sends a known-length POST body with content-length in Chrome-like order", async () => {
    const seen: { headers: Array<[string, string]> | null } = { headers: null };
    await libcurlRequest(
      fakeClient(seen) as never,
      new URL("https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute"),
      "POST",
      "f.req=%5B%5B%5B%22UEkKwb%22%5D%5D%5D&",
      [
        ["user-agent", "UA"],
        ["x-same-domain", "1"],
        ["sec-ch-ua", '"Chromium";v="159"'],
        ["content-type", "application/x-www-form-urlencoded;charset=utf-8"],
        ["accept", "*/*"],
        ["referer", "https://accounts.google.com/"],
        ["priority", "u=1, i"],
        ["accept-encoding", "br, gzip, deflate"],
      ],
      undefined,
    );
    expect(seen.headers).toEqual([
      ["accept", "*/*"],
      ["accept-encoding", "br, gzip, deflate"],
      ["content-length", "37"],
      ["content-type", "application/x-www-form-urlencoded;charset=utf-8"],
      ["priority", "u=1, i"],
      ["referer", "https://accounts.google.com/"],
      ["sec-ch-ua", '"Chromium";v="159"'],
      ["user-agent", "UA"],
      ["x-same-domain", "1"],
    ]);
  });
});
