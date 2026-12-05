import { describe, expect, it } from "vitest";

import { mapRefreshHeader, resolveCharset } from "../headers";
import { redactSecrets } from "../diag";
import { schemeSourceMatches, sourceMatches } from "../csp-enforce";

/* #722 scout fixes, app lane: single-quoted Refresh unquoting, BOM
   outranking the header charset for CSS/scripts, CSP3 scheme
   matching, and every-Cookie-pair redaction. */

describe("#722 mapRefreshHeader", () => {
  it("unquotes a single-quoted url like a double-quoted one", () => {
    const h = new Headers();
    h.set("refresh", "5; url='https://example.com/next?a=1'");
    mapRefreshHeader(h, "https://site.example/");
    const out = h.get("refresh")!;
    expect(out).toContain("url=/");
    expect(out).not.toContain("'");
    expect(out).not.toContain("example.com");
  });

  it("keeps the double-quoted behavior", () => {
    const h = new Headers();
    h.set("refresh", '5; url="https://example.com/next"');
    mapRefreshHeader(h, "https://site.example/");
    expect(h.get("refresh")).toContain("url=/");
  });
});

describe("#722 resolveCharset BOM priority", () => {
  const utf16le = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);

  it("a BOM outranks the header label for scripts and stylesheets", () => {
    // header claims utf-8, BOM says utf-16le: the BOM wins
    expect(resolveCharset("text/javascript; charset=utf-8", utf16le, false)).toBe("utf-16le");
    expect(resolveCharset("text/css; charset=utf-8", utf16le, false)).toBe("utf-16le");
  });

  it("a BOM still outranks the header label for documents", () => {
    expect(resolveCharset("text/html; charset=windows-1252", utf16le, true)).toBe("utf-16le");
  });

  it("without a BOM the header label still applies", () => {
    expect(resolveCharset("text/javascript; charset=windows-1252", new Uint8Array([0x41]), false)).toBe(
      "windows-1252",
    );
  });
});

describe("#722 CSP3 scheme matching", () => {
  it("http: admits https, https: stays exact", () => {
    expect(schemeSourceMatches("http", "https")).toBe(true);
    expect(schemeSourceMatches("http", "http")).toBe(true);
    expect(schemeSourceMatches("https", "http")).toBe(false);
    expect(schemeSourceMatches("https", "https")).toBe(true);
  });

  it("ws:/wss: reach plain http(s) fetches and their own schemes", () => {
    expect(schemeSourceMatches("ws", "http")).toBe(true);
    expect(schemeSourceMatches("wss", "https")).toBe(true);
    expect(schemeSourceMatches("ws", "ws")).toBe(true);
    expect(schemeSourceMatches("wss", "wss")).toBe(true);
    expect(schemeSourceMatches("ftp", "ftp")).toBe(true);
  });

  it("sourceMatches routes scheme sources through the CSP3 rule", () => {
    const plan = { selfOrigin: "https://page.example", pageScheme: "https:" } as never;
    expect(sourceMatches({ k: "scheme", scheme: "http" }, new URL("https://cdn.example/x.js"), plan)).toBe(true);
    expect(sourceMatches({ k: "scheme", scheme: "ws" }, new URL("https://cdn.example/sock"), plan)).toBe(true);
    expect(sourceMatches({ k: "scheme", scheme: "https" }, new URL("http://cdn.example/x.js"), plan)).toBe(false);
  });
});

describe("#722 redactSecrets cookie pairs", () => {
  it("redacts every Cookie pair, not just the first", () => {
    expect(redactSecrets("Cookie: SESSION=abc; OTHER=def; path=/")).toBe("Cookie: [redacted]");
  });

  it("redacts any Authorization scheme", () => {
    expect(redactSecrets("authorization: Bearer xyz")).toBe("authorization: [redacted]");
    expect(redactSecrets("authorization: Mac abc123")).toBe("authorization: [redacted]");
  });
});
