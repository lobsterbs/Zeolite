import { describe, expect, it } from "vitest";
import { establishContext, establishFromClientUrl, navRealmDest, pruneDeadWindowContexts, unambiguousWindowContext, vouchesBrowsingSurface, type VirtualContext } from "../vctx";



const signIn = (map: Map<string, VirtualContext>, id = "w1") =>
  establishContext(
    map,
    id,
    "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F",
  );

const fresh = (): Map<string, VirtualContext> => new Map();

describe("navigation realm fallback (#708 run-8 class)", () => {
  it("routes a context-less bare-src subframe navigation to the live page's home", () => {
    const map = fresh();
    signIn(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("keeps the request's own query on the resolved destination", () => {
    const map = fresh();
    signIn(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", "?x=1"),
    ).toBe("https://accounts.google.com/_/bscframe?x=1");
  });

  it("resolves against the establishing document's origin, not its path", () => {
    const map = fresh();
    establishContext(map, "w1", "https://accounts.google.com/v3/signin/identifier");
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("fails closed when live window contexts sit on different upstream origins (#687)", () => {
    const map = fresh();
    signIn(map);
    establishContext(map, "w2", "https://example.com/");
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("fails closed with no live window context", () => {
    expect(
      navRealmDest(fresh(), "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("skips worker contexts in the unambiguity count (#596)", () => {
    const map = fresh();
    establishContext(map, "k1", "https://example.com/worker.js", "worker");
    signIn(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("fails closed when only worker contexts are live", () => {
    const map = fresh();
    establishContext(map, "k1", "https://example.com/worker.js", "worker");
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("keeps non-GET and subresource-shaped requests on the honest escape", () => {
    const map = fresh();
    signIn(map);
    expect(
      navRealmDest(map, "POST", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
    expect(
      navRealmDest(map, "GET", "no-cors", "script", "/_/bscframe", ""),
    ).toBeNull();
    expect(
      navRealmDest(map, "GET", "navigate", "script", "/_/bscframe", ""),
    ).toBeNull();
    expect(
      navRealmDest(map, "GET", "cors", "empty", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("never hijacks a top-level document navigation (the address-bar class)", () => {
    const map = fresh();
    signIn(map);
    expect(
      navRealmDest(map, "GET", "navigate", "document", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("never routes the host's own origin-root surfaces (boot guest host, engine assets)", () => {
    const map = fresh();
    signIn(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/guest-host.html", ""),
    ).toBeNull();
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/devtools.html", ""),
    ).toBeNull();
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/sw.js", ""),
    ).toBeNull();
  });
});



const checkConnection = (map: Map<string, VirtualContext>, id = "f1") =>
  establishContext(
    map,
    id,
    "https://accounts.youtube.com/checkconnection",
    "window",
    false,
    true,
  );

describe("navigation realm fallback, subframe tier (#708 run-12 race)", () => {
  it("resolves the botguard home when the CheckConnection subframe established first (the runs 10-12 race)", () => {
    const map = fresh();
    signIn(map);
    checkConnection(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("keeps the strict unambiguity pass failing closed on the same map (the cdn-cgi capability arm must not loosen)", () => {
    const map = fresh();
    signIn(map);
    checkConnection(map);
    expect(unambiguousWindowContext(map)).toBeUndefined();
    expect(unambiguousWindowContext(map, true)?.targetOrigin).toBe(
      "https://accounts.google.com",
    );
  });

  it("still fails closed when two TOP-LEVEL windows sit on different origins (multi-tab #687 preserved)", () => {
    const map = fresh();
    signIn(map);
    establishContext(map, "w2", "https://example.com/");
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("skips several cross-origin subframes, not just one", () => {
    const map = fresh();
    signIn(map);
    checkConnection(map);
    establishContext(map, "f3", "https://play.google.com/embed", "window", false, true);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("keeps a lone subframe context as the honest home (unchanged)", () => {
    const map = fresh();
    checkConnection(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.youtube.com/_/bscframe");
  });

  it("stamps the flag at the establish seam and passes it through the client-URL rehydration", () => {
    const map = fresh();
    expect(checkConnection(map)?.subframe).toBe(true);
    expect(signIn(map)?.subframe).toBeUndefined();
    const rehydrated = establishFromClientUrl(
      map,
      "f9",
      "https://proxy.example/zl-nav/x/https%3A%2F%2Faccounts.youtube.com%2Fc",
      (u) => decodeURIComponent(u.pathname.split("/").pop() ?? ""),
      false,
      true,
    );
    expect(rehydrated?.subframe).toBe(true);
  });
});





const signInPane = (map: Map<string, VirtualContext>, id = "p1") =>
  establishContext(
    map,
    id,
    "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F",
    "window",
    true,
    true,
    true,
  );

describe("navigation realm fallback, pane main-surface tier (#708 run-20 race)", () => {
  it("resolves the botguard home when the pane page is itself a subframe and the CheckConnection won the race", () => {
    const map = fresh();
    checkConnection(map);
    signInPane(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("keeps the pane main surface in the tiered pass (the strict pass stays ambiguous)", () => {
    const map = fresh();
    checkConnection(map);
    signInPane(map);
    expect(unambiguousWindowContext(map)).toBeUndefined();
    expect(unambiguousWindowContext(map, true)?.targetOrigin).toBe(
      "https://accounts.google.com",
    );
  });

  it("still fails closed when two pane main surfaces sit on different origins (#687 preserved)", () => {
    const map = fresh();
    signInPane(map);
    establishContext(map, "p2", "https://example.com/", "window", true, true, true);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  it("keeps a pane page resolvable against several foreign child subframes", () => {
    const map = fresh();
    checkConnection(map);
    establishContext(map, "f3", "https://play.google.com/embed", "window", false, true);
    signInPane(map);
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });
});



describe("dead window context pruning (#708 run-20 pool honesty)", () => {
  it("prunes a dead foreign context and unblocks the strict pass", async () => {
    const map = fresh();
    signIn(map);
    establishContext(map, "d1", "https://example.com/", "window", false, true);
    
    const clients = { get: async (id: string) => (id === "d1" ? null : { id }) };
    await pruneDeadWindowContexts(map, clients, new Promise(() => {}));
    expect(unambiguousWindowContext(map)?.targetOrigin).toBe(
      "https://accounts.google.com",
    );
  });

  it("keeps entries whose lookup outlives the budget (fail closed)", async () => {
    const map = fresh();
    signIn(map);
    establishContext(map, "d1", "https://example.com/", "window", false, true);
    const clients = { get: () => new Promise(() => {}) };
    await pruneDeadWindowContexts(map, clients, Promise.resolve());
    expect(map.size).toBe(2);
  });

  it("never deletes a live client's context", async () => {
    const map = fresh();
    signIn(map, "w1");
    const clients = { get: async (id: string) => ({ id }) };
    await pruneDeadWindowContexts(map, clients, Promise.resolve());
    expect(map.size).toBe(1);
  });
});


describe("navigation realm fallback, browsing-surface vouch tier (#708 run-21 race)", () => {
  it("resolves the botguard home when the pane AND the CheckConnection widget both carry the #611 shape (the run-21 pool)", () => {
    const map = fresh();
    const pane = establishContext(
      map,
      "p1",
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F",
      "window",
      true,
      true,
      true,
    );
    const widget = establishContext(
      map,
      "f1",
      "https://accounts.youtube.com/generate_204?check=1",
      "window",
      true,
      true,
    );
    expect(pane?.browsingSurface).toBe(true);
    expect(widget?.mainSurface).toBe(true);
    expect(widget?.browsingSurface).toBeUndefined();
    expect(unambiguousWindowContext(map)).toBeUndefined();
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });

  it("fails closed (the honest escape) when the pane's vouch was never established - the tier must not guess from the shape", () => {
    const map = fresh();
    establishContext(
      map,
      "f1",
      "https://accounts.youtube.com/generate_204?check=1",
      "window",
      true,
      true,
    );
    establishContext(
      map,
      "p1",
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F",
      "window",
      true,
      true,
    );
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBeNull();
  });

  
  it("resolves the botguard home when the pane's vouch rides the boot-page bridge root and the widget established first (the run-23 pool)", async () => {
    
    const bootClients = (c: unknown): { get(id: string): Promise<unknown> } => ({
      get: (_id: string) => Promise.resolve(c),
    });
    const bootBudget = (): Promise<unknown> =>
      new Promise((resolve) => setTimeout(resolve, 5));
    const map = fresh();
    const boot = { type: "window", frameType: "nested", url: "https://content.example/zlsw-register" };
    const paneVouched = await vouchesBrowsingSurface(
      map,
      bootClients(boot),
      bootBudget(),
      "boot-1",
      undefined,
      "https://content.example",
    );
    expect(paneVouched).toBe(true);
    const pane = establishContext(
      map,
      "p1",
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F",
      "window",
      true,
      true,
      paneVouched === true,
    );
    establishContext(
      map,
      "f1",
      "https://accounts.youtube.com/generate_204?check=1",
      "window",
      true,
      true,
    );
    expect(pane?.browsingSurface).toBe(true);
    expect(unambiguousWindowContext(map)).toBeUndefined();
    expect(
      navRealmDest(map, "GET", "navigate", "iframe", "/_/bscframe", ""),
    ).toBe("https://accounts.google.com/_/bscframe");
  });
});


describe("browsing-surface vouch (#708 run-21 oracle)", () => {
  const neverBudget = (): Promise<never> => new Promise(() => {});
  const smallBudget = (): Promise<unknown> =>
    new Promise((resolve) => setTimeout(resolve, 5));
  const fakeClients = (c: unknown): { get(id: string): Promise<unknown> } => ({
    get: (_id: string) => Promise.resolve(c),
  });

  it("vouches through the initiator's own vouched context (the pane re-drive chain), map-only, no lookup", async () => {
    const map = fresh();
    establishContext(map, "p1", "https://accounts.google.com/", "window", true, true, true);
    await expect(
      vouchesBrowsingSurface(map, fakeClients(null), neverBudget(), undefined, "p1", "https://shell.example"),
    ).resolves.toBe(true);
  });

  it("vouches a root this worker cannot see (the cross-origin host shell, or a dead continuation root)", async () => {
    await expect(
      vouchesBrowsingSurface(fresh(), fakeClients(null), smallBudget(), "shell-1", undefined, "https://content.example"),
    ).resolves.toBe(true);
  });

  it("vouches a visible root that is the single-origin host shell (top-level, engine origin, non-engine path)", async () => {
    const shell = { type: "window", frameType: "top-level", url: "https://shell.example/" };
    await expect(
      vouchesBrowsingSurface(fresh(), fakeClients(shell), smallBudget(), "shell-1", undefined, "https://shell.example"),
    ).resolves.toBe(true);
  });

  
  it("vouches a visible root that is the split-origin boot-page bridge (nested host-path client, the run-23 conviction)", async () => {
    const boot = { type: "window", frameType: "nested", url: "https://content.example/zlsw-register" };
    await expect(
      vouchesBrowsingSurface(fresh(), fakeClients(boot), smallBudget(), "boot-1", undefined, "https://content.example"),
    ).resolves.toBe(true);
  });

  it("refuses a visible root at a proxied query-handle URL (the widget class never vouches)", async () => {
    const pane = { type: "window", frameType: "nested", url: "https://content.example/?zlNavh=tok" };
    await expect(
      vouchesBrowsingSurface(fresh(), fakeClients(pane), smallBudget(), "r", undefined, "https://content.example"),
    ).resolves.toBe(false);
  });

  it("refuses a visible root parked on an engine route path (the gate's proxied class fails closed)", async () => {
    const navh = { type: "window", frameType: "top-level", url: "https://shell.example/__zl_navh__/x" };
    await expect(
      vouchesBrowsingSurface(fresh(), fakeClients(navh), smallBudget(), "r", undefined, "https://shell.example"),
    ).resolves.toBe(false);
  });

  it("refuses a rootless page mint with an unvouched initiator (the widget class never vouches)", async () => {
    const map = fresh();
    establishContext(map, "c1", "https://accounts.youtube.com/", "window", true, true);
    await expect(
      vouchesBrowsingSurface(map, fakeClients(null), smallBudget(), undefined, "c1", "https://content.example"),
    ).resolves.toBe(false);
  });

  it("fails closed when the root lookup outlives the budget", async () => {
    await expect(
      vouchesBrowsingSurface(fresh(), { get: (_id: string) => neverBudget() }, smallBudget(), "shell-1", undefined, "https://content.example"),
    ).resolves.toBe(false);
  });

  it("fails closed when the root lookup rejects", async () => {
    await expect(
      vouchesBrowsingSurface(fresh(), { get: (_id: string) => Promise.reject(new Error("gone")) }, smallBudget(), "shell-1", undefined, "https://content.example"),
    ).resolves.toBe(false);
  });

  it("stores browsingSurface only when true, and flows it through the client-URL rehydration", () => {
    const map = fresh();
    expect(
      establishContext(map, "a", "https://x.example/", "window", false, true, false)?.browsingSurface,
    ).toBeUndefined();
    expect(
      establishContext(map, "b", "https://x.example/", "window", false, true, true)?.browsingSurface,
    ).toBe(true);
    const rehydrated = establishFromClientUrl(
      map,
      "c",
      "https://proxy.example/zl/x/https%3A%2F%2Fx.example%2F",
      (u) => decodeURIComponent(u.pathname.split("/").pop() ?? ""),
      false,
      true,
      true,
    );
    expect(rehydrated?.browsingSurface).toBe(true);
  });
});
