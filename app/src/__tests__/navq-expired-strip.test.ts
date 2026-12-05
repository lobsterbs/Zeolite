import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  b64uEncode,
  buildQueryHandleUrl,
  decodeClientUrl,
  decodeQueryHandle,
  queryHandleToken,
  setRouteKey,
  setScheme,
} from "../codec";

/* #633: #558 stripped only LIVE origin-only zlNavh tokens, so a
   token past NAVH_TTL_MS (120 s) that still rode a re-minted
   destination was kept as an "impostor" and stacked one identical
   param per navigation cycle (the Google sign-in capture: three
   concatenated zlNavh tokens on one committed URL, then nested inside
   Google's own continue param). The fixed contract: expired engine
   tokens strip like live ones at the mint and never ride the decoded
   destination; page-authored impostors keep the documented ride. */

const ENGINE = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

beforeEach(() => {
  setScheme("/j/");
  setRouteKey(KEY);
});

afterEach(() => {
  setRouteKey(null);
  setScheme("/j/");
});

const expiredTok = () =>
  queryHandleToken(new URL(buildQueryHandleUrl("https://x.example/p?a=1", -1)!, ENGINE).search)!;
const liveTok = () =>
  queryHandleToken(new URL(buildQueryHandleUrl("https://x.example/live", 60_000)!, ENGINE).search)!;

describe("expired zlNavh strip (#633)", () => {
  it("the mint strips expired tokens; a decoded destination never re-stacks them", () => {
    const tok = expiredTok();
    /* the byte-exact capture shape: two stacked identical tokens plus
       a live one on the same committed search */
    const dest =
      "https://x.example/p?a=1&b=2&zlNavh=" + tok + "&zlNavh=" + tok + "&zlNavh=" + liveTok();
    const committed = buildQueryHandleUrl(dest)!;
    const cu = new URL(committed, ENGINE);
    expect(cu.searchParams.getAll("zlNavh")).toHaveLength(1);
    expect(cu.searchParams.get("a")).toBe("1");
    expect(cu.searchParams.get("b")).toBe("2");
  });

  it("the mint still strips a live token (#558 parity)", () => {
    const dest = "https://x.example/p?a=1&zlNavh=" + liveTok();
    const cu = new URL(buildQueryHandleUrl(dest)!, ENGINE);
    expect(cu.searchParams.getAll("zlNavh")).toHaveLength(1);
  });

  it("an impostor zlNavh param keeps riding at the mint", () => {
    const dest = "https://x.example/p?x=1&zlNavh=pagevalue";
    const cu = new URL(buildQueryHandleUrl(dest)!, ENGINE);
    const all = cu.searchParams.getAll("zlNavh");
    expect(all).toHaveLength(2);
    expect(all).toContain("pagevalue");
  });

  it("decodeQueryHandle drops an expired token; the live token names the page", () => {
    const u = new URL(
      "/p?a=1&zlNavh=" + expiredTok() + "&zlNavh=" + liveTok() + "&b=2",
      ENGINE,
    );
    expect(decodeQueryHandle(u)?.destination).toBe("https://x.example/p?a=1&b=2");
  });

  it("an all-expired search still fails closed (never an origin)", () => {
    const u = new URL("/p?zlNavh=" + expiredTok(), ENGINE);
    expect(decodeQueryHandle(u)).toBeNull();
    expect(decodeClientUrl(u)).toBeNull();
  });

  it("a page-authored impostor keeps riding the decoded destination (ride contract)", () => {
    const u = new URL(
      "/p?a=1&zlNavh=pagevalue&zlNavh=" + liveTok() + "&b=2",
      ENGINE,
    );
    expect(decodeQueryHandle(u)?.destination).toBe(
      "https://x.example/p?a=1&zlNavh=pagevalue&b=2",
    );
  });
});

describe("expired origin recovery for derived context (#633)", () => {
  it("an all-expired search names the page only under the expired opt-in", () => {
    const u = new URL("/p?a=1&zlNavh=" + expiredTok(), ENGINE);
    expect(decodeQueryHandle(u)).toBeNull();
    expect(decodeQueryHandle(u, { expired: true })?.destination).toBe("https://x.example/p?a=1");
  });

  it("the recovered origin is token-bound; the visible page supplies only the path", () => {
    /* encodeNavHandle stores the origin only (#144), so the pasting
       page controls the visible path and search but never the
       origin: the recovered destination stays inside the mint. */
    const u = new URL("/elsewhere?a=1&zlNavh=" + expiredTok(), ENGINE);
    expect(decodeQueryHandle(u, { expired: true })?.destination).toBe(
      "https://x.example/elsewhere?a=1",
    );
  });

  it("a tampered token keeps failing closed under the opt-in", () => {
    const tok = expiredTok();
    const bad = tok.slice(0, -2) + (tok.endsWith("aa") ? "bb" : "aa");
    const u = new URL("/p?zlNavh=" + bad, ENGINE);
    expect(decodeQueryHandle(u, { expired: true })).toBeNull();
  });

  it("the expired token strips from the recovered destination", () => {
    const u = new URL("/p?zlNavh=" + expiredTok() + "&a=1", ENGINE);
    expect(decodeQueryHandle(u, { expired: true })?.destination).toBe("https://x.example/p?a=1");
  });
});

describe("#708 ghost NAVP tail under a committed query handle", () => {
  const acctTok = () =>
    queryHandleToken(new URL(buildQueryHandleUrl("https://accounts.google.com/", 60_000)!, ENGINE).search)!;

  it("the prel tail is peeled and resolved, never composed verbatim upstream", () => {
    /* the live 21-39 strand: the follow-up navigation to
       /_/bscframe/__zl_prel__/%2Fguest-host.html?zlNavh=<MAC> must not
       reach upstream with the ghost segment inside the path. */
    const u = new URL("/_/bscframe/__zl_prel__/%2Fguest-host.html?zlNavh=" + acctTok(), ENGINE);
    const d = decodeQueryHandle(u);
    expect(d).not.toBeNull();
    expect(d!.destination).toBe("https://accounts.google.com/guest-host.html");
    expect(d!.destination).not.toContain("__zl_prel__");
  });

  it("a root-relative prel tail anchors at the token-named origin", () => {
    const u = new URL("/v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe?zlNavh=" + acctTok(), ENGINE);
    const d = decodeQueryHandle(u);
    expect(d!.destination).toBe("https://accounts.google.com/_/bscframe");
  });

  it("an absolute impostor tail fails closed", () => {
    const u = new URL(
      "/p/__zl_prel__/%2F%2Fevil.example%2Fx?zlNavh=" + acctTok(),
      ENGINE,
    );
    expect(decodeQueryHandle(u)).toBeNull();
  });
});
