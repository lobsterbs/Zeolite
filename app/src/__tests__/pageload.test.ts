import { afterEach, describe, expect, it } from "vitest";
import { bscframeDoc, initScript, siteToken, initSplicePoint, SPA404_WATCHER, BLOCKED_NOTICE_WATCHER, ANCHOR_DL_WATCHER } from "../pageload";
import { b64uEncode, setRouteKey } from "../codec";

const DEST = "https://real.site/deep/page?q=1";
const DEST2 = "https://other.site/";


describe("siteToken (issue #32)", () => {
  it("is stable per site across pages and reloads", () => {
    expect(siteToken(DEST)).toBe(siteToken("https://real.site/other"));
    expect(siteToken(DEST)).toBe(siteToken(DEST));
  });

  it("differs between sites and never reveals the origin", () => {
    const a = siteToken(DEST);
    const b = siteToken(DEST2);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[a-z0-9]+$/);
    expect(a).not.toContain("real.site");
  });

  it("falls back to one stable token for opaque destinations", () => {
    expect(siteToken("about:blank")).toBe(siteToken("data:text/plain,hi"));
    expect(siteToken("")).toMatch(/^[a-z0-9]+$/);
  });
});
describe("initScript (issue #32)", () => {
  it("injects the opaque site identity, never the destination", () => {
    const s = initScript(DEST, null);
    /* #456 gate 4: the own-404 watcher now rides the same splice. */
    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        "</script>",
    );
    /* #236: the hostless vpath rides the identity, the host never */
    expect(s).toContain('"vpath":"/deep/page?q=1"');
    expect(s).not.toContain("real.site");
    expect(s).not.toContain(DEST);
  });

  it("rides the fingerprint profile on the same first chunk", () => {
    const s = initScript(DEST, "/*fp*/");
    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        '</script><script>/*fp*/</script>',
    );
  });
});

/* #55 follow-up: the site token is a keyed MAC when a route key is
   active, fnv1a only in the keyless degraded mode. */
describe("siteToken (keyed mode)", () => {
  const KEY = b64uEncode(new Uint8Array(16).fill(0x5a));

  afterEach(() => setRouteKey(null));

  it("mints a keyed token no origin dictionary can reverse", () => {
    setRouteKey(KEY);
    const a = siteToken(DEST);
    expect(a).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(a).not.toBe(siteToken(DEST2));
    expect(a).not.toContain("real.site");
  });

  it("stays stable per origin and rotates with the key", () => {
    setRouteKey(KEY);
    const a = siteToken(DEST);
    expect(a).toBe(siteToken("https://real.site/other"));
    setRouteKey(b64uEncode(new Uint8Array(16).fill(0x7f)));
    expect(siteToken(DEST)).not.toBe(a);
  });

  it("falls back to the fnv1a token without a key (degraded mode)", () => {
    const legacy = siteToken(DEST);
    setRouteKey(KEY);
    const keyed = siteToken(DEST);
    expect(keyed).not.toBe(legacy);
    setRouteKey(null);
    expect(siteToken(DEST)).toBe(legacy);
  });

  it("initScript injects the keyed identity, never the destination", () => {
    setRouteKey(KEY);
    const s = initScript(DEST, null);
    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        "</script>",
    );
    expect(s).not.toContain("real.site");
    expect(s).not.toContain(DEST);
  });
});

/* Quirks fix (issue A): the init script must splice AFTER the doctype -
   a script start tag before <!doctype html> puts the parser in quirks
   mode and the doctype is then ignored. Doctype-less documents keep
   the stream-start placement (index 0) so they stay in quirks mode,
   no accidental upgrade. */
describe("initScript fragment restore (#543)", () => {
  it("restores a redirect fragment in the current engine URL without a route or destination host", () => {
    const s = initScript("https://real.site/deep/page?q=1#target-id", null);
    expect(s).toContain('history.replaceState(history.state,"",location.pathname+location.search+h)');
    expect(s).toContain('document.getElementById(id)');
    expect(s).toContain('"#target-id"');
    expect(s).not.toContain("real.site");
    expect(s).not.toContain("https://");
  });
  it("does not add fragment work when the destination has no fragment", () => {
    const s = initScript(DEST, null);
    /* the real URL stays the opaque route; fragment restore must not appear. */
    expect(s).not.toContain("location.search+h");
  });
});

describe("initScript vpath (#236)", () => {
  it("carries the real hostless path, search and hash", () => {
    const s = initScript("https://real.site/a/b?x=1#h", null);
    expect(s).toContain('"vpath":"/a/b?x=1#h"');
    expect(s).not.toContain("real.site");
  });

  it("is empty for opaque destinations", () => {
    expect(initScript("about:blank", null)).toContain('"vpath":""');
    expect(initScript("data:text/plain,hi", null)).toContain('"vpath":""');
  });
});

describe("initSplicePoint (quirks fix)", () => {
  it("splices after a leading doctype", () => {
    expect(initSplicePoint("<!doctype html><html>")).toBe(15);
    expect(initSplicePoint("<!DOCTYPE HTML>\n<html>")).toBe(15);
    expect(initSplicePoint('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN"><html>')).toBe(50);
  });

  it("skips leading BOM, whitespace and comments", () => {
    expect(initSplicePoint("﻿<!doctype html><p>")).toBe(16);
    expect(initSplicePoint("  \n\t<!doctype html><p>")).toBe(19);
    expect(initSplicePoint("<!-- hi -->\n<!doctype html><p>")).toBe(27);
    expect(initSplicePoint("<!--a--><!--b--><!doctype html>")).toBe(31);
  });

  it("skips an XML prolog (bogus comment) before the doctype", () => {
    const prolog = '<?xml version="1.0" encoding="UTF-8"?>';
    expect(initSplicePoint(prolog + "<!DOCTYPE html><p>")).toBe(prolog.length + 15);
    expect(initSplicePoint("<?xml version='1.0'?>\n<!doctype html><p>")).toBe(37);
    expect(initSplicePoint("<?xml version=\"1.0\"?><p>")).toBe(0); /* prolog, then no doctype */
    expect(initSplicePoint("<?xml version=\"1.0\"")).toBeNull(); /* prolog not closed yet */
  });

  it("returns null while a doctype is split across chunks", () => {
    expect(initSplicePoint("<!doctype ht")).toBeNull();
    expect(initSplicePoint("<!doctype html")).toBeNull(); /* no ">" yet */
    expect(initSplicePoint("  <!-- st")).toBeNull(); /* comment not closed */
    expect(initSplicePoint("<!")).toBeNull(); /* could still grow into a doctype */
    expect(initSplicePoint("")).toBeNull();
  });

  it("decides at end of stream what the held head could not", () => {
    expect(initSplicePoint("<!doctype ht", true)).toBe(0);
    expect(initSplicePoint("  <!-- st", true)).toBe(0);
    expect(initSplicePoint("", true)).toBe(0);
  });

  it("places at stream start when no doctype can follow", () => {
    expect(initSplicePoint("<p>hello")).toBe(0);
    expect(initSplicePoint("plain text")).toBe(0);
    expect(initSplicePoint("<!CDATA[x")).toBe(0); /* not a doctype */
    expect(initSplicePoint("<!-- c --><div>")).toBe(0); /* comment then element, no doctype */
  });
});


describe("initScript location-origin flag (#725)", () => {
  it("rides the init for gated sites only, without destination data", () => {
    const s = initScript(DEST, null, "virtual");
    expect(s).toContain('"locationOrigin":"virtual"');
    /* the mode string carries no destination data (#32 property) */
    expect(s).not.toContain(DEST);
    expect(s).not.toContain("real.site");
    const plain = initScript(DEST, null);
    expect(plain).not.toContain("locationOrigin");
    expect(initScript(DEST, null, "native")).not.toContain("locationOrigin");
  });

  it("rides the eval-shim arm key only on explicit opt-in (#726 run 18)", () => {
    expect(initScript(DEST, null, "virtual", "on")).toContain('"evalShim":"on"');
    /* default off: no evalShim key in the init state at all */
    expect(initScript(DEST, null, "virtual")).not.toContain("evalShim");
    expect(initScript(DEST, null, "virtual", "off")).not.toContain("evalShim");
  });
});

describe("bscframe sentinel scope (#708 run 23)", () => {
  it("matches only the bscframe sentinel path", () => {
    expect(bscframeDoc("https://accounts.google.com/_/bscframe")).toBe(true);
    expect(bscframeDoc("https://accounts.google.com/_/bscframe?x=1")).toBe(true);
    expect(bscframeDoc("https://accounts.google.com/v3/signin/identifier")).toBe(false);
    expect(bscframeDoc("https://accounts.google.com/_/bscframe/x")).toBe(false);
    expect(bscframeDoc("https://engine.host/j/opaque")).toBe(false);
    expect(bscframeDoc("not-a-url")).toBe(false);
  });

  it("emits the eval-proxy arm only when passed on", () => {
    expect(initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on")).toContain('"evalProxy":"on"');
    const page = initScript("https://accounts.google.com/v3/signin/identifier", null, "virtual", "on", "off");
    expect(page).not.toContain("evalProxy");
    expect(page).toContain('"evalShim":"on"');
  });

  it("emits the split renamer arm key only when passed on (#708 run 28)", () => {
    expect(initScript(DEST, null, "virtual", "off", "off", false, "on")).toContain('"evalShimRenamer":"on"');
    expect(initScript(DEST, null, "virtual")).not.toContain("evalShimRenamer");
    expect(initScript(DEST, null, "virtual", "off", "off", false, "off")).not.toContain("evalShimRenamer");
  });

  /* #714 gsign-b8: the SW-side virtual-path channel - the parent
     pane's virtual path+query rides the init ONLY on the SW-marked
     bscframe sentinel document, validated as a hostless path. */
  it("carries ancPath on the marked sentinel document only (#714 b8)", () => {
    const sentinel = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "/v3/signin/identifier?continue=x&hl=en#top");
    expect(sentinel).toContain('"ancPath":"/v3/signin/identifier?continue=x&hl=en#top"');
    /* evalSentinel mark alone also carries it */
    const sentinel2 = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "off", "off", false, "off", "on", "on", "off", "/v3/signin/challenge/pwd");
    expect(sentinel2).toContain('"ancPath":"/v3/signin/challenge/pwd"');
    /* a page document never carries it, even if a caller passes it */
    const page = initScript("https://accounts.google.com/v3/signin/identifier", null, "virtual", "on", "off", false, "off", "off", "off", "off", "/v3/signin/identifier");
    expect(page).not.toContain("ancPath");
    /* no mark at all: no payload */
    const plain = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "off", "off", false, "off", "off", "off", "off", "/v3/signin/identifier");
    expect(plain).not.toContain("ancPath");
    /* default (no ancPath argument): nothing emitted */
    expect(initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on")).not.toContain("ancPath");
  });

  it("drops a non-path ancPath (fail-closed, never guessed) (#714 b8)", () => {
    const s = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "https://evil.example/v3/signin/identifier");
    expect(s).not.toContain("ancPath");
    const empty = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "");
    expect(empty).not.toContain("ancPath");
  });
});

