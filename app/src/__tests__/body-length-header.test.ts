import { describe, expect, it } from "vitest";
import { emptyBodyLengthHeader, libcurlRequest } from "../libcurl-transport-vendored";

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
