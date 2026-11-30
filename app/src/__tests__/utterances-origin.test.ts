import { beforeEach, describe, expect, it } from "vitest";
import {
  b64uEncode,
  buildQueryHandleUrl,
  encodeDest,
  encodeNavHandle,
  setRouteKey,
  setScheme,
} from "../codec";
import { virtualUtterancesOrigin } from "../request";

/* The utterances widget origin= seam (#727, the #112 co= class): the
   utteranc.es client.js loader names the page in origin= on the
   utterances.html widget frame from the cleaned location
   (LegacyUnforgeable), so the frame carries the engine origin and the
   utterances.json origins allowlist refuses every comment post. The
   widget helper pins the issue's URL shape: /utterances.html with
   percent-encoded parameters. */
const ENGINE = "https://lobsterbrowse-beta.onrender.com";
const widget = (origin: string, extra = "") =>
  "https://utteranc.es/utterances.html?origin=" +
  encodeURIComponent(origin) +
  (extra ? "&" + extra : "");
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));
const ENC = new TextEncoder();
const PAGE = "https://blog.example.org/post/utterances-test?hl=en";

describe("virtualUtterancesOrigin (#727 utterances class)", () => {
  beforeEach(() => {
    setScheme("/j/");
    setRouteKey(null);
  });

  it("rewrites an origin= naming the engine route to the page url", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const inUrl = widget(ENGINE + encodeDest(PAGE), "repo=blog%2Fcomments&issue-term=pathname");
    expect(virtualUtterancesOrigin(inUrl, ref, ENGINE)).toBe(
      widget(PAGE, "repo=blog%2Fcomments&issue-term=pathname"),
    );
  });

  it("rewrites the explicit-port engine origin form too", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    expect(
      virtualUtterancesOrigin(widget(ENGINE + ":443" + encodeDest(PAGE)), ref, ENGINE),
    ).toBe(widget(PAGE));
  });

  it("rewrites a bare engine-origin origin=", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    expect(virtualUtterancesOrigin(widget(ENGINE), ref, ENGINE)).toBe(widget(PAGE));
  });

  it("rides url= and pathname= untouched (the issue scopes origin= only)", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const rider =
      "url=" +
      encodeURIComponent(ENGINE + encodeDest(PAGE)) +
      "&pathname=" +
      encodeURIComponent("/post/utterances-test");
    const inUrl = widget(ENGINE + encodeDest(PAGE), rider);
    expect(virtualUtterancesOrigin(inUrl, ref, ENGINE)).toBe(widget(PAGE, rider));
  });

  it("leaves an origin= naming another origin alone", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const inUrl = widget("https://widget.example.net/page");
    expect(virtualUtterancesOrigin(inUrl, ref, ENGINE)).toBe(inUrl);
  });

  it("leaves non-utteranc.es hosts and non-widget paths alone", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const other = "https://www.example.org/utterances.html?origin=" + encodeURIComponent(ENGINE);
    expect(virtualUtterancesOrigin(other, ref, ENGINE)).toBe(other);
    const loader = "https://utteranc.es/client.js?origin=" + encodeURIComponent(ENGINE);
    expect(virtualUtterancesOrigin(loader, ref, ENGINE)).toBe(loader);
  });

  it("rewrites through a nav-handle referrer", () => {
    setRouteKey(KEY);
    const token = encodeNavHandle(PAGE)!;
    const ref = ENGINE + "/__zl_navh__/" + token + "/post/utterances-test?hl=en";
    expect(virtualUtterancesOrigin(widget(ENGINE + encodeDest(PAGE)), ref, ENGINE)).toBe(widget(PAGE));
  });

  it("rewrites through a query-shape referrer (Injector default)", () => {
    setRouteKey(KEY);
    const h = buildQueryHandleUrl(PAGE);
    expect(h).not.toBeNull();
    const ref = ENGINE + h;
    expect(virtualUtterancesOrigin(widget(ENGINE + encodeDest(PAGE)), ref, ENGINE)).toBe(widget(PAGE));
  });

  it("rewrites through a legacy /zl/ referrer (cold-start seam)", () => {
    const ref = ENGINE + "/zl/" + b64uEncode(ENC.encode(PAGE));
    expect(virtualUtterancesOrigin(widget(ENGINE + encodeDest(PAGE)), ref, ENGINE)).toBe(widget(PAGE));
  });

  it("passes through when the referrer never decodes (no invented fallback)", () => {
    setRouteKey(KEY);
    const inUrl = widget(ENGINE + encodeDest(PAGE));
    expect(virtualUtterancesOrigin(inUrl, ENGINE + "/zl/garbage!!", ENGINE)).toBe(inUrl);
    expect(virtualUtterancesOrigin(inUrl, "", ENGINE)).toBe(inUrl);
  });

  it("rewrites through the initiator context when given", () => {
    setRouteKey(KEY);
    expect(virtualUtterancesOrigin(widget(ENGINE + encodeDest(PAGE)), "", ENGINE, PAGE)).toBe(widget(PAGE));
  });

  it("passes a malformed percent-encoded origin= through unchanged", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const inUrl = "https://utteranc.es/utterances.html?origin=%E0%A4%A";
    expect(virtualUtterancesOrigin(inUrl, ref, ENGINE)).toBe(inUrl);
  });
});

