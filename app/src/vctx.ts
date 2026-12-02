/* Per-client virtual context routing (issue #33).

   A proxied page's relative request arrives as an engine-origin
   request with no destination inside. The old recovery,
   referrerDest(), trusts a header the page and browser both
   influence (no-referrer strips it; missing referrer fell to the
   embedder origin). The fetch event carries a stronger identity:
   clientId / resultingClientId. The worker maps client ids to a
   small VirtualContext, established when the client's document or
   worker script is served from a decodable engine route, and
   resolves escaped same-origin paths against it first. Referrer
   decoding survives only as a compatibility fallback.

   Scope choices, honestly:
   - The map is memory-only; a restarted SW re-establishes per
     client from the first decodable request. Client ids die
     with their worker - nothing worth persisting.
   - "Establish or update" replaces the entry whole on the next
     navigation that creates the client (one Map.set, no request
     sees a half-replaced context). Subresource routes never
     touch the entry (currentUrl is the document's address).
   - The issue's profileId/cookieJarId/storageNamespace/
     routePrefix fields are deliberately absent: that state lives
     in cookies.ts/rules.ts/codec.ts and duplication would fork
     the truth.
   - Worker contexts use the worker's own client id from its
     script route, never a page referrer (rule 5).

   Pure code: the map is a parameter, so restart, replacement,
   isolation and missing-referrer behavior are all unit-tested. */

import { isEngineAsset } from "./codec";
import { senderIsHostPage } from "./cpgate";

export interface VirtualContext {
  /** Map key: the SW-assigned client id. */
  id: string;
  /** Same value as id; kept for the issue #33 shape. */
  clientId: string;
  /** Upstream origin of the establishing document or worker script. */
  targetOrigin: string;
  /** The full upstream URL that established the context (with query). */
  currentUrl: string;
  /** #596: client shape for the guest clients facade - "window" for
      document navigations, "worker"/"sharedworker" for worker-script
      destinations. Absent means the pre-#596 window default. */
  clientKind?: "window" | "worker" | "sharedworker";
  /** #611: the client is a browsing pane's main surface (its document
      was served from a minted navigation handle), so its own
      navigations are top-level for Sec-Fetch purposes. Absent or
      false means subframe semantics (fail closed). */
  mainSurface?: boolean;
  /** #708 (run 12): the client is a nested subframe - its context
      was established from an iframe-destination navigation - so for
      the tiered nav-realm unambiguity pass it is a child of a
      proxied surface, not an independent browsing surface. Absent or
      false keeps top-level semantics (fail closed). */
  subframe?: boolean;
  /** #708 (run 21): does the navigation's provenance vouch the NEW client as the
   tab's browsing surface? The #611 shape class cannot answer this: the navguard
   re-drives child-realm navigations through the same query-handle shape, so run
   21's CheckConnection widget carried mainSurface true and the tier kept it.
   The honest oracle is WHO drove the navigation: the initiator's own context is
   already vouched (the pane re-driving itself; the chain never starts from a
   widget, because a widget's context is never vouched); the token carries a
   rootClientId, and roots are bound only by provenance (the #41 host gate at
   zl:navHandle, the host shell, or a requester whose own context was vouched,
   the zl:mint propagation), so a root this worker CANNOT see (clients resolves
   definite null: the cross-origin host shell, or a dead continuation root of a
   vouched mint) IS the host-side vouch, and a visible root vouches exactly when
   the #41 gate's OWN host-page classifier admits it (senderIsHostPage): the
   single-origin host shell AND the split-origin bridge (the /zlsw-register boot
   page, a NESTED host-path client relaying the shell's mints) are both the
   host's agents. #708 run 23: the run-21 stance refused that bridge, so a
   split-origin pane was NEVER vouched and the tier was vacuous whenever the
   widget established first. The gate admits only host-path clients to mint, so
   the classifier that guards the mint is the classifier that vouches the root;
   a proxied page can never sit on a host-path client URL. Anything else (a
   rootless page mint, the widget class; a visible root the gate would refuse; a
   lookup that rejects or outlives the budget) fails closed to a widget stamp.
   Pure: the map, the clients facade and the budget are parameters.
 */
  browsingSurface?: boolean;
}

/** Default cap for the context map. Client ids are never reused; past
    this many live proxied clients the oldest contexts drop and those
    clients (if somehow still alive) fall back to the referrer path.
    #708 run 20: for the unambiguity passes a stale entry is NOT only
    memory - a dead foreign entry keeps every later bare-path subframe
    ambiguous - so the #101 seam prunes dead clients before them. */
export const VCTX_CAP = 256;

/** Install (or atomically replace) a client's context. The entry is
    constructed whole, then written with one Map.set. Returns null and
    writes nothing for unparseable or non-http(s) targets: a context is
    never established for an origin the engine would not proxy. */
export function establishContext(
  map: Map<string, VirtualContext>,
  clientId: string,
  target: string,
  kind: "window" | "worker" | "sharedworker" = "window",
  mainSurface = false,
  subframe = false,
  browsingSurface = false,
): VirtualContext | null {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const ctx: VirtualContext = {
    id: clientId,
    clientId,
    targetOrigin: u.origin,
    currentUrl: target,
    clientKind: kind,
    /* #611: stored only when true, so an absent field always means
       subframe semantics for any reader. */
    ...(mainSurface ? { mainSurface: true } : {}),
    /* #708 run 12: same stored-only-when-true fail-closed rule. */
    ...(subframe ? { subframe: true } : {}),
    /* #708 run 21: same stored-only-when-true fail-closed rule. */
    ...(browsingSurface ? { browsingSurface: true } : {}),
  };
  map.set(clientId, ctx);
  return ctx;
}

/** The requesting client's context, if the worker knows one. */
export function contextOf(
  map: Map<string, VirtualContext>,
  clientId: string | undefined,
): VirtualContext | undefined {
  return clientId ? map.get(clientId) : undefined;
}

/** Resolve an escaped same-origin path against the client's context.
    Directory-relative tails ("img/x.png") resolve against the
    establishing document's full URL (its directory); absolute paths
    (leading "/") resolve to the origin root, unchanged. Null when no
    context exists (the caller falls back to referrer decoding, then
    passthrough) or when the path does not parse against it. */
export function resolveRelative(
  map: Map<string, VirtualContext>,
  clientId: string | undefined,
  path: string,
): string | null {
  const ctx = contextOf(map, clientId);
  if (!ctx) return null;
  try {
    return new URL(path, ctx.currentUrl).href;
  } catch {
    return null;
  }
}

/** Last-resort home for a same-origin path issued by a realm the worker
    cannot key to a context: a blob: challenge iframe/worker spawned by a
    proxied page has no decodable client URL (establishFromClientUrl
    installs nothing for opaque URLs) and its referrer is opaque too, so
    its root-relative site paths (Cloudflare's /cdn-cgi/ challenge scripts
    are the live case) would otherwise strand at the #101 passthrough and
    the origin server's content-typeless 404 MIME-blocks the script.

    #687 fail-closed: the home is only returned when it is UNAMBIGUOUS.
    Every live window context must sit on the SAME upstream origin, so
    whichever one is picked the resolved dest is identical (the usual
    single-proxied-tab Turnstile boot). With window contexts on two or
    more DIFFERENT origins (two proxied tabs on different sites) the
    realm cannot be tied to any one of them - a blob: client's URL is
    opaque and its referrer does not decode, and any decodable client
    URL or referrer was already consumed by the context/referrer
    recovery upstream - so this returns undefined and the caller keeps
    the honest passthrough: a context-less realm must never be routed to
    a different virtual site (that leaked the other site's jar cookies
    upstream, #687). Worker contexts are skipped as before. In the
    tiered pass a subframe context that is itself a browsing pane's
    main surface (#611 + #708 run 21) is kept: on the pane shell the
    browsing page is a destination-iframe client, and the keep class
    is the browsingSurface vouch, not the #611 shape. The #101 seam prunes
    dead clients before these passes, so the pool this pass sees is
    honest about liveness. Pure, total. */
export function unambiguousWindowContext(
  map: Map<string, VirtualContext>,
  ignoreSubframes = false,
): VirtualContext | undefined {
  const pass = (skipSubframes: boolean): VirtualContext | undefined => {
    let last: VirtualContext | undefined;
    let origin: string | undefined;
    for (const c of map.values()) {
      if (c.clientKind === "worker" || c.clientKind === "sharedworker") continue;
      /* #708 run 12: a context stamped subframe is a child of a live
         proxied surface, not an independent browsing surface; only
         the tiered pass (navRealmDest) may skip it.
         #708 run 20: EXCEPT a subframe context carrying the #611
         mainSurface class - on the pane shell the browsing page
         itself commits as a destination-iframe client (its document
         was served from a minted handle), so it is a pane's main
         surface, not a child widget; skipping it left the tier
         vacuous and the botguard frame escaped (run 20). Fail
         closed: mainSurface must be exactly true.
         #708 run 21: WRONG KEEP CLASS - the navguard re-drives
         child-realm navigations through the same query-handle
         shape, so run 21's CheckConnection widget carried
         mainSurface true too; the tier kept both contexts, the
         pool stayed ambiguous and the botguard frame escaped
         again. The keep class is browsingSurface (the INITIATOR's
         vouch, resolved at the establish seam), never the #611
         shape. Fail closed: browsingSurface must be exactly
         true. */
      if (skipSubframes && c.subframe && c.browsingSurface !== true) continue;
      if (last !== undefined && c.targetOrigin !== origin) return undefined;
      last = c;
      origin = c.targetOrigin;
    }
    return last;
  };
  const strict = pass(false);
  if (strict !== undefined || !ignoreSubframes) return strict;
  return pass(true);
}

/** Keep the context map bounded: past max entries the oldest
    (insertion-order) contexts drop. Pure, total, never throws. */
export function capContexts(map: Map<string, VirtualContext>, max: number): void {
  if (max <= 0 || map.size <= max) return;
  for (const id of map.keys()) {
    if (map.size <= max) break;
    map.delete(id);
  }
}

/** #708 (run 20): a dead client's context outlives the client (the
    map only LRU-caps), and both unambiguity passes iterate the map,
    so one stale window context on a foreign origin keeps every later
    bare-path subframe ambiguous forever. The #101 seam calls this
    before the nav-realm pass: prune entries whose client the worker
    can no longer see (a falsy clients.get answer - Chromium resolves
    null, the TS lib types undefined). Fail closed: only a definite
    "no such client" answer deletes - a lookup that rejects or does
    not answer inside the caller's budget keeps its entry. Pure: the
    map, the clients facade and the budget are parameters. */
export async function pruneDeadWindowContexts(
  map: Map<string, VirtualContext>,
  clients: { get(id: string): Promise<unknown> },
  budget: Promise<unknown>,
): Promise<void> {
  const dead: string[] = [];
  await Promise.all(
    [...map.keys()].map(async (id) => {
      try {
        const outcome = await Promise.race([
          clients.get(id).then(
            /* Chromium resolves null (TS lib says undefined) for an
               unknown client; every falsy answer is a definite "no
               such client". A truthy answer is alive. */
            (c) => (c ? "alive" : "dead"),
            () => "unknown",
          ),
          budget.then(() => "unknown", () => "unknown"),
        ]);
        if (outcome === "dead") dead.push(id);
      } catch {
        /* never delete on a rejected lookup */
      }
    }),
  );
  for (const id of dead) map.delete(id);
}


/** #708 (run 21): does the navigation's provenance vouch the NEW
    client as the tab's browsing surface? The #611 shape class cannot
    answer this: the navguard re-drives child-realm navigations
    through the same query-handle shape, so run 21's CheckConnection
    widget carried mainSurface true and the tier kept it. The honest
    oracle is WHO drove the navigation:
    - the initiator's own context is already vouched (the pane
      re-driving itself - the chain never starts from a widget,
      because a widget's context is never vouched);
    - the token carries a rootClientId. Roots are bound only by
      provenance - the #41 host gate at zl:navHandle (the host shell)
      or a requester whose own context was vouched (the zl:mint
      propagation) - so a root this worker CANNOT see (clients
      resolves definite null: the cross-origin host shell, or a dead
      continuation root of a vouched mint) IS the host-side vouch,
      and a visible root vouches exactly when the #41 gate's OWN
      host-page classifier admits it (senderIsHostPage): the
      single-origin host shell AND the split-origin bridge - the
      /zlsw-register boot page, a NESTED host-path client that
      relays the shell's mints - are both the host's agents.
      #708 run 23: the run-21 stance (top-level, outside the
      engine's own paths) refused that bridge, so a split-origin
      pane was NEVER vouched and the tier was vacuous whenever the
      widget established first. The gate admits only host-path
      clients to mint, so the classifier that guards the mint is
      the same classifier that vouches the root; a proxied page
      can never sit on a host-path client URL.
    Anything else - a rootless page mint (the widget class), a
    visible root the gate would refuse (a proxied query-handle or
    engine-route client), a lookup that rejects or outlives the
    budget - fails closed to a widget stamp. Pure: the map, the
    clients facade and the budget are
    parameters. */
export async function vouchesBrowsingSurface(
  map: Map<string, VirtualContext>,
  clients: { get(id: string): Promise<unknown> },
  budget: Promise<unknown>,
  rootClientId: string | undefined,
  initiatorId: string | undefined,
  engineOrigin: string,
): Promise<boolean> {
  /* the pane re-drive chain: map-only, no lookup on the nav path */
  if (initiatorId && map.get(initiatorId)?.browsingSurface === true) return true;
  if (!rootClientId) return false;
  let client: unknown;
  try {
    const lookup = await Promise.race([
      clients.get(rootClientId).then(
        (c) => ({ ok: true as const, c }),
        () => null,
      ),
      budget.then(() => null, () => null),
    ]);
    if (lookup === null) return false; /* budget spent: fail closed */
    client = lookup.c;
  } catch {
    return false;
  }
  /* definite null: the host-side vouch (see the doc above) */
  if (!client) return true;
  /* #708 run 23: the visible-root arm defers to the #41 gate's own
     host-page classifier instead of a second shape opinion. The only
     clients ever bound as a navHandle root are the same clients the
     gate admits to mint (same-origin, host path, no query-handle
     token), so a root the gate would classify as a host page IS the
     host-side vouch - including the split-origin /zlsw-register boot
     page bridge, a nested host-path frame the run-21 top-level
     stance refused. senderIsHostPage never throws and fails closed
     on an unparseable URL. */
  const c = client as { type?: string; url?: string };
  if (c.type !== "window" || typeof c.url !== "string") return false;
  return senderIsHostPage(c.url, engineOrigin);
}

/** #535: a service-worker restart wipes this map while every proxied
    page it served stays open, and their next same-origin relative
    request arrives with a client id the fresh worker has never seen.
    The browser-committed client URL is the one recovery source the
    worker can trust: decode it with the engine's own route decoder (a
    parameter, keeping this module pure) and install the context whole.
    Any URL the decoder rejects (a blob: worker client, the landing
    page, a pushed non-route path) installs nothing: fail-closed, the
    caller keeps the honest error. */
export function establishFromClientUrl(
  map: Map<string, VirtualContext>,
  clientId: string,
  clientUrl: string,
  decode: (u: URL) => string | null,
  mainSurface = false,
  subframe = false,
  browsingSurface = false,
): VirtualContext | null {
  let u: URL;
  try {
    u = new URL(clientUrl);
  } catch {
    return null;
  }
  const target = decode(u);
  if (!target) return null;
  /* #611: surface class flows through the client-URL rehydration so
     a restarted worker restores it from the same shape oracle. */
  /* #708 run 12: the subframe class flows through rehydration the
     same way, from the client's frameType. */
  /* #708 run 21: the browsing-surface vouch flows through too - the
     CALLER resolves it from the committed token's rootClientId
     (expired decode permitted); a rootless page mint stays a
     widget here. */
  return establishContext(map, clientId, target, "window", mainSurface, subframe, browsingSurface);
}
/** #708 (run 8): a context-less same-origin SUBFRAME navigation, a parser- or
   script-created iframe whose src no rewriter arm minted (Google botguard
   /_/bscframe, the query-handle sign-in page) arrives with no bearing clientId
   and no decodable referrer, so the #101 escape answered it with the origin SPA
   catch-all, rendering the host shell inside the frame. The creating page is
   still live here; its window context is the only honest home left, under the
   #687 unambiguity rule the cdn-cgi arm uses (all live window contexts on ONE
   upstream origin, else the frame cannot be attributed). #708 run 12: the rule
   raced. The sign-in page's accounts.youtube.com CheckConnection iframe is
   itself an iframe-destination navigation with a decodable src, so the
   establish seam installs a WINDOW context for it; landing before the botguard
   navigation turns the pool ambiguous and the frame escapes. Tier used here,
   nowhere else: a subframe-stamped context is a child of a proxied surface, not
   an independent browsing surface; the tiered pass skips it before failing. Two
   top-level windows on different origins stay ambiguous; the cdn-cgi capability
   arm keeps the strict rule. #708 run 20/21: the tier raced on the pane shell
   twice. The browsing page commits inside a pane frame, so the establish seam
   stamps it subframe WITH the #611 mainSurface class (minted handle). Run 20's
   tier skipped every subframe and went vacuous; run 21's kept every subframe
   whose mainSurface shape was true, but the navguard re-drives the
   CheckConnection child realm through the same query-handle shape, so the
   widget carried the class too and the frame escaped again. The tier now keeps
   subframe contexts whose browsingSurface is true (the INITIATOR's vouch
   resolved at the establish seam); the seam prunes dead client contexts first.
   Narrower than the #101 cdn-cgi arm on purpose: GET iframe navigations only (a
   top-level navigation to a bare path may be an address-bar load of the host
   app and must keep the passthrough; #511 recovers via its own client context),
   and host-owned origin-root surfaces (boot page guest-host iframe, engine
   assets) answer from the origin server, never the proxied site.
 */
export function navRealmDest(
  map: Map<string, VirtualContext>,
  method: string,
  mode: string,
  destination: string,
  pathname: string,
  search: string,
): string | null {
  if (method !== "GET") return null;
  if (mode !== "navigate") return null;
  if (destination !== "iframe") return null;
  if (isEngineAsset(pathname) || pathname === "/guest-host.html") return null;
  /* #708 run 12: the tiered pass - skip subframe contexts (children
     of a proxied surface) before failing; strict ambiguity between
     top-level windows still fails closed. */
  const ctx = unambiguousWindowContext(map, true);
  if (!ctx || !ctx.currentUrl) return null;
  try {
    const dest = new URL(pathname + search, ctx.currentUrl).href;
    if (!/^https?:$/.test(new URL(dest).protocol)) return null;
    return dest;
  } catch {
    return null;
  }
}

