/* Xylene #299: stray top-level loads of bare content paths. A proxied
   page can break out into a popup or a fresh top-level context aimed
   straight at a plain engine-origin path (the MSAL authorize URL is
   built from the real window.location.origin), and a noopener popup
   carries no client fields and no referrer, so none of the engine's
   attribution arms (client context, referrer, realm) can name a home
   for the path. Without a guard the SPA fallback then serves the host
   shell AT the content URL and the user rests top-level on it. The
   guard recaptures the destination as an in-app tab (the #416 zlescape
   channel, reconstructed against the live window home) and folds this
   window to the shell root with one same-origin 302, so the user never
   rests top-level on a content URL unless they navigated there
   themselves. Wired in sw.ts ahead of handleFetch; requests the engine
   can attribute in STANDALONE mode (no registered embedder: the
   #511 context arm, the proxied-client registry, the navstore arm,
   the referrer arm) keep their existing ladder behavior, and every
   engine-owned surface (nav markers, the /zlsw mount, the /zl-*
   routes, the active route prefix with any tail) is excluded so
   engine routes and error pages answer normally. Embedded mode is
   absolute (operator rule, Xylene #299): with a registered embedder
   origin every stray top-level load is recaptured - the 2026-12-02
   live incident had a proxied pane's window.open (a NEW client)
   carry a same-origin decodable referrer that the referrer arm
   trusted, so the popup was served 200 top-level at the content
   URL. The embedder origin is also restored from durable storage at
   boot (embedderstore), so a restarted worker keeps the gate from
   its first fetch. The fold target is the shell root, or the
   embedder origin root when a split-origin shell registered itself
   (zl:embedderOrigin), so a recaptured window never rests top-level
   on the engine/content origin. Pure predicates are exported so the
   regression check can pin every exclusion. */

import { engineOwnedPath, legacyRouteShaped, queryHandleToken, referrerDest } from "./codec";
import { isProxiedClientId } from "./cpgate";
import { DIAG } from "./diag";
import { raceBoot } from "./lifecycle";
import { navGetSync } from "./navstore";
import { netLogPush } from "./netlog";
import { classifyRtype, reqDest } from "./request";
import { embedderGateActive, embedderRegistered, embedderRestoreDone, ensureSplitConfigSeeded, ensureSplitConfigSeededDeep, getEmbedderOrigin, realmOriginFor, setEmbedderOrigin, VCTX } from "./swstate";
import { contextOf, unambiguousWindowContext } from "./vctx";

declare const self: ServiceWorkerGlobalScope;

const STRAY_LOOKUP_BUDGET_MS = 1_500;
/* 2026-12-03 fifth live escape: how long a clientless recapture waits
   for the boot page's registration to land before keeping the honest
   scope-root fold. Mutable only through the test seam below so the
   suite never pays the real bound. */
let strayEmbedderWaitMs = 15_000;

/** Test seam: tighten the clientless-recapture registration wait so
    the suite runs in milliseconds (the production bound is 15s). */
export function strayEmbedderWaitForTests(ms: number): void {
  strayEmbedderWaitMs = ms;
}

/* 2026-12-03 sixth live escape: how long the fold-time boot-page ask
   is bounded by. Mutable only through the test seam below. Raised to
   5s by the seventh escape and to 8s by the eighth: the fold already
   waits up to 15s for a registration, so the ask bound must not be
   the tightest link when the worker is busy mid-redirect, and the
   ask now RESCANS for the boot client inside this budget (a single
   scan misses a boot page that is mid-reload or not yet listed after
   a worker swap). */
let strayAskBudgetMs = 8_000;
/* Eighth-escape poll interval between boot-client rescans inside the
   ask budget. Mutable only through the test seam below. */
let strayAskPollMs = 400;

/** Test seam: tighten the boot-page ask bound so the suite runs in
    milliseconds. */
export function strayAskWaitForTests(ms: number): void {
  strayAskBudgetMs = ms;
}

/** Test seam: tighten the boot-client rescan poll interval so the
    suite runs in milliseconds (the production interval is 400ms). */
export function strayAskPollForTests(ms: number): void {
  strayAskPollMs = ms;
}

/* 2026-12-04 tenth live escape (Xylene #299): clients the engine parked
   on the self-healing bounce page. A bounce client carries no virtual
   context and is never a nested pane, so its own root reload or F5 fell
   through every gate below and the SPA fallback served the shell at the
   content root - the exact forbidden rest (live reproduction:
   probe-stray19/20 on pin 262). Memory-only by design (like VCTX): the
   set lives with the worker that served the bounce. Bounded FIFO so a
   long-lived worker cannot grow it without limit. */
const bounceClients = new Set<string>();
const BOUNCE_CLIENTS_CAP = 128;

function noteBounceClient(clientId: string): void {
  if (!clientId) return;
  bounceClients.add(clientId);
  if (bounceClients.size > BOUNCE_CLIENTS_CAP) {
    for (const k of bounceClients.keys()) {
      bounceClients.delete(k);
      break;
    }
  }
}

/** True when a request is a GET top-level document navigation to a
    same-origin bare path that is not the shell root or an engine
    surface. Pure so tests can pin every exclusion. */
export function isStrayTopLevelLoad(
  method: string,
  mode: string,
  destination: string,
  pathname: string,
  search: string,
  scopeRoot: string,
): boolean {
  if (method !== "GET") return false;
  if (mode !== "navigate") return false;
  if (destination !== "document") return false;
  if (pathname === scopeRoot || pathname === "/index.html" || pathname === "/guest-host.html") return false;
  if (queryHandleToken(search) !== null) return false;
  if (legacyRouteShaped(pathname)) return false;
  /* engineOwnedPath (codec chunk) subsumes isEngineAsset and every
     other engine-owned surface, including the active route prefix
     with any tail so malformed route tails keep their fail-closed
     handling */
  if (engineOwnedPath(pathname)) return false;
  return true;
}

/** True when the engine's own attribution arms can name a home for
    this request - STANDALONE mode only (no registered embedder): the
    target client's virtual context (a proxied window navigating
    itself), the cookie-transport proxied-client registry, the
    navstore arm, or a decodable engine-route referrer. Those
    requests keep the ordinary #511/#33 ladder inside handleFetch.
    EMBEDDED mode (a registered embedder origin, zl:embedderOrigin,
    restored durably at boot) attributes NOTHING: the operator rule
    (Xylene #299) is absolute - no popup and no existing-window
    navigation may rest the top window on a bare content path, and a
    same-origin decodable referrer is exactly what a proxied pane
    carries when it breaks out via window.open or top.location (live
    incident 2026-12-02: the popup was served 200 top-level on the
    content origin). The gate also fails closed while the durable
    embedder restore is still pending at cold start. */
/** True when the fetch's initiator client is one of this worker's own
   NESTED frames (a pane or subframe), i.e. a script inside an embedded
   page is driving a top-level navigation. A top-level window navigating
   itself never carries the subframe stamp (no context means top-level
   semantics, fail closed). 2026-12-03 ninth live escape: with the gate
   disarmed the attribution arms below vouched for exactly these
   pane-initiated top loads, so a pane breaking out via top.location to
   the content root was served instead of recaptured. */
function initiatorIsNestedPane(e: FetchEvent): boolean {
  const cid = e.clientId;
  if (!cid) return false;
  return contextOf(VCTX, cid)?.subframe === true;
}

/** Deep oracle for a disarmed root load: does the fetch's client id
    name one of this worker's own live window clients? Semantics
    measured on the live engine (probe-reload-semantics, Chromium):
    a same-window navigation or reload of a controlled top-level
    window carries the OLD document's window client id, and
    clients.get resolves it (type "window") even while the old
    document is not yet controlled - so the standalone self-navigation
    keeps its serve. A pane-driven top breakout carries the id of the
    NEW document (live pin 262 netlog: the authorize pane is client
    2bdd5578 while the pane-driven top load of "/" carries 674435f4,
    the id the escaped page's own subresources then reuse), which does
    not exist yet at fetch time, so the lookup answers null; a popup
    carries no client id at all. Neither shape is breakout evidence
    on its own: the location-targeting CI proved a fresh tab's first
    root load looks identical (run 47355112719 on 3c925968 held the
    new tab on the bounce page until history.back() returned it to
    about:blank with no proxied frame), so both fall through to the
    boot-page evidence check below, which alone decides. The eleventh fix
    keyed on replacesClientId instead, but this Chromium leaves
    replacesClientId EMPTY on every ordinary same-window navigation
    and reload, so the "replaces nothing" branch recaptured the
    engine's own shell loads and broke the e2e warm-reload claim (CI
    run 47352165754, location-targeting suite); the twelfth live
    escape (2026-12-04, live pin 264) had already removed the
    referrer from the evidence (the MSAL initiator strips it), so the
    client-id lookup carries the first cut and the boot-page
    evidence below the second. A live boot page client
    (/zlsw-register, the split-origin shell's hidden pane, alive
    for the life of the shell tab and destroyed only at the
    breakout's commit, so it is still listed at fetch time) is
    embedded-session evidence: recapture, and the bounce page asks
    that same boot page for the embedder and folds. No boot page
    (a standalone fresh tab, a standalone popup, an address-bar
    load) keeps the pre-existing serve. A clients.get rejection
    fails OPEN to the pre-existing serve rather than trapping a
    standalone reload on the bounce page. Bounded. */
export async function strayTopLevelLoadIsBreakout(e: FetchEvent): Promise<boolean> {
  const cid = e.clientId;
  if (cid) {
    try {
      const c = (await raceBoot(self.clients.get(cid), "stray initiator lookup", STRAY_LOOKUP_BUDGET_MS)) as {
        type?: string;
      } | null | undefined;
      if (!!c && c.type === "window") {
        /* Thirteenth live escape (2026-12-04, live pin 265): a window
           the ENGINE manages (a proxied page client, a client with a
           virtual context, a realm-adopted origin) that rests
           top-level on this origin is an escaped page, and its own
           reload loop was re-served forever by the unconditional
           shortcut. Only a window the engine does NOT manage keeps
           the serve here: the same-origin embedder's own shell, an
           engine surface. An engine-managed window falls through to
           the boot-page evidence: recapture while the split shell's
           boot page is live (the fold's ask then returns the tab to
           the app), keep the serve in genuine standalone mode. */
        if (!contextOf(VCTX, cid)?.currentUrl && !isProxiedClientId(cid) && !realmOriginFor(cid)) {
          /* Fourteenth live escape (2026-12-04, live pin 266): client
             evidence no longer decides split mode. A window the engine
             does not manage was served unconditionally - including the
             SPA the fallback had already landed on the content root,
             whose own reloads then looped forever. Consult the origin
             server's deployment config: when /build names a split
             shell the load is a breakout and the fold returns the
             tab to the app; a standalone deployment (no field)
             keeps the pre-existing serve. */
          /* Sixteenth live escape (Xylene #299, 2026-12-05, live pin
             277): an UNREACHABLE config is not a standalone answer.
             Fail closed - recapture - unless the config was actually
             read and says standalone. */
          return (await ensureSplitConfigSeededDeep()) !== "standalone";
        }
      }
    } catch {
      /* Fifteenth live escape (Xylene #299, 2026-12-05, live pin 276):
         a clients.get rejection used to fail OPEN to a serve here,
         resting a breakout top-level load on the content root. Fall
         through to the boot-page and deployment-config evidence below,
         which fails closed in split mode. */
    }
  }
  if (await bootPageClientLive()) return true;
  /* Fourteenth live escape: a dead boot page no longer vouches a
     serve in split mode - the config decides. Fifteenth live escape:
     the config retry is deep, so a cold origin server still arms the
     gate before the oracle answers. */
  /* Sixteenth live escape: the same fail-closed rule on the
     boot-page fall-through - an unknown config recaptures instead of
     serving a top-level document. */
  return (await ensureSplitConfigSeededDeep()) !== "standalone";
}

/** Embedded-session evidence for the deep oracle: is a boot page
    client (/zlsw-register) live in this worker right now? The boot
    page is the split-origin shell's hidden pane (cpgate HOST_PATHS,
    #107 phase 2); it exists only while a shell tab embeds this
    engine - standalone main.ts opens none - and it stays listed for
    the life of the shell tab, so at the fetch of a pane-driven top
    breakout (whose commit destroys the shell tab only after the
    fetch) it is still there. A few quick passes cover a boot page
    that is mid-reload or not yet listed after a worker swap (the
    eighth live escape taught that one matchAll scan can miss it).
    Any failure answers false: no evidence, keep the serve. Bounded. */
async function bootPageClientLive(): Promise<boolean> {
  try {
    const deadline = Date.now() + STRAY_LOOKUP_BUDGET_MS;
    for (let pass = 0; pass < 3; pass++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const wins = (await raceBoot(
        self.clients.matchAll({ includeUncontrolled: true, type: "window" }),
        "stray boot page scan",
        left,
      )) as { type?: string; url?: string }[] | null | undefined;
      for (const c of wins ?? []) {
        try {
          if (c.type !== "window") continue;
          if (new URL(c.url ?? "", self.location.origin).pathname !== "/zlsw-register") continue;
          return true;
        } catch {
          /* unreadable client: skip */
        }
      }
      if (pass < 2) await new Promise((r2) => setTimeout(r2, 25));
    }
    return false;
  } catch {
    return false;
  }
}

/** Sync prefilter for the deep oracle: a disarmed top-level document
    navigation of this origin - every path, every method. Twelfth live
    escape (Xylene #299, 2026-12-04): the eleventh fix required the
    referrer to be a same-origin non-root document URL, but the
    initiator's referrer policy is not the engine's to control - the
    real MSAL breakout strips the referrer, so the prefilter answered
    false and the SPA fallback served the shell at the content root on
    live pin 264. The referrer is policy-dependent and therefore
    useless as a discriminator; the initiator-lookup oracle below is
    the only robust signal, so the prefilter admits every disarmed
    same-origin root document navigation and the oracle sorts a
    standalone self-navigation (the fetch's client id resolves to
    this worker's own window client, keeps the serve) from breakouts
    (a popup carries no client id, a pane-driven breakout carries the
    not-yet-existing NEW document's id; both answer null and the
    boot-page evidence check decides: recapture only while the
    shell's boot page client is live, keep the serve otherwise - a
    standalone fresh tab has no boot page, the location-targeting CI
    shape, run 47355112719). The armed gate answers every document navigation already.
    The client id is useless as an initiator signal (on a navigation
    request it names the NEW document, the eleventh live escape), so
    it is not consulted. Pure, no awaits.
    Thirteenth live escape (Xylene #299, 2026-12-04, live pin 265):
    the root-only prefilter left every OTHER top-level document load
    to the sync ladder's carve-outs - the ladder is GET-only and it
    excludes tokened, legacy-route and engine-owned paths wholesale -
    so a pane-initiated breakout to a handle or tokened route (or a
    form POST to a bare path) was served through the ordinary
    pipeline while the gate read disarmed; the served site page then
    walked the tab to the content root and its own reload loop
    persisted (the oracle's window-client shortcut re-served the
    escaped window forever). The prefilter now admits EVERY disarmed
    same-origin top-level document navigation; the oracle sorts. */
export function mayRecaptureStrayTopLevelDeep(e: FetchEvent): boolean {
  if (embedderGateActive()) return false;
  if (e.request.mode !== "navigate" || e.request.destination !== "document") return false;
  let url: URL;
  try {
    url = new URL(e.request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  return true;
}

export function strayTopLevelAttributed(e: FetchEvent, url: URL): boolean {
  if (embedderGateActive()) return false;
  const cid = e.clientId;
  if (cid && !initiatorIsNestedPane(e) && (contextOf(VCTX, cid)?.currentUrl || isProxiedClientId(cid))) return true;
  /* navstore arm: a pushed clean URL (a stored nav handle minted for
     a committed proxied navigation) carries a record under the global
     path key, so a deep-link load or reload of it restores its tab
     instead of being recaptured - even when the navigating window is
     the shell itself. Only engine-minted paths ever have records. */
  if (navGetSync(cid || e.resultingClientId || "", url)) return true;
  /* Standalone referrer arm: with no registered embedder there is no
     shell to fold into, so top-level loads keep the original
     attribution behavior. In embedded mode the gate above already
     returned false. 2026-12-03 fourth live recurrence (fresh-origin
     unarmed window): the arm may only vouch when the initiator is
     one of this worker's own clients. A top-level navigation whose
     initiator carries no client id is cross-origin - in genuine
     standalone mode the top window is this origin and is controlled,
     so its navigations always carry one. On a fresh content origin
     the embedder gate stays unarmed until the register handshake
     lands (the shell's readiness bound can discard a late ack), and
     in that window a pane's decodable engine-route referrer vouched
     for the pane's own MSAL top redirect of the split shell; the
     served load landed the SPA-fallback shell on the authorize
     path. Requiring the initiator client keeps every standalone
     shape (a controlled shell or pane navigating itself, popups
     minted by proxied pages) and recaptures the cross-origin
     class. */
  if (cid && !initiatorIsNestedPane(e) && e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) return true;
  return false;
}

/** The sync gate wired ahead of handleFetch in sw.ts: a stray
    top-level load is recaptured only when it is a bare-path document
    navigation the engine cannot attribute. */
export function shouldRecaptureStrayTopLevel(e: FetchEvent): boolean {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return false;
  const scopeRoot = new URL(self.registration.scope).pathname;
  /* 2026-12-03 live escape, second follow-up (Xylene #299): in SPLIT
     mode (a cross-origin embedder registered) NO top-level document
     load of this origin is legitimate. The shell lives on the
     embedder origin, panes are iframes (destination iframe/frame,
     never document), and the fold itself leaves this origin, so
     every top-level document load - any method, any path, tokened
     or engine-owned - is recaptured and folded to the embedder
     origin. The first root fix covered only tokenless GET root
     loads; live probe-stray10 on pin 251 convicted the remaining
     pass-throughs: a pane form POST to the content root committed
     the top window (the root branch was GET-only), and a pane
     top.location = location.href committed onto the engine-owned
     /zlsw-register path (the pane location reports the engine
     origin, #725, and engine-owned paths were excluded wholesale).
     The operator rule is absolute, so split mode is too. A
     same-origin embedder (the shell IS this origin) and standalone
     mode keep the ladder below unchanged: folding to the same
     root would loop, and standalone has no shell to fold into. */
  if (embedderGateActive()) {
    /* 2026-12-03 second live recurrence (third follow-up): the gate is
       armed while the durable origin restore is still pending
       (embedderGateActive is origin !== "" || pending), and a
       cross-origin test against an EMPTY origin read false, so during
       every worker cold start and the mid-session update swap a
       top-level load of the root, an engine-owned path, a tokened
       load or a POST passed through and committed (the pane escape
       landed inside that window and bootRecover restored the session
       at the content root). Fail closed: while the gate is armed and
       the origin is unknown or unreadable, recapture every top-level
       document load. The recapture fold awaits the bounded restore
       before choosing its target, so the window self-heals to the
       embedder origin; a KNOWN same-origin embedder still passes
       (folding to the same root would loop). */
    let cross = false;
    let pending = false;
    try {
      const emb = getEmbedderOrigin();
      if (emb === "") {
        pending = true;
      } else {
        cross = new URL(emb).origin !== self.location.origin;
      }
    } catch {
      pending = true; /* unreadable origin: fail closed */
    }
    /* #813: the network inspector host page (#649) is the one
       engine-owned surface an operator legitimately opens TOP-LEVEL
       on the content origin; the absolute split rule folded it to
       the shell, so the inspector was unreachable in the only
       deployment shape that needs it. Exempt both mount shapes (the
       split /zlsw/devtools.html and the root /devtools.html, the two
       paths cpgate HOST_PATHS classifies); the ladder below passes
       them via engineOwnedPath and the deep gate disarms under an
       active embedder, so this branch is the only fold site. Worst
       case admitted: a pane parking the top window on the redacted,
       privacy-gated inspector instead of the shell SPA. */
    const inspectorHostPage = url.pathname === "/zlsw/devtools.html" || url.pathname === "/devtools.html";
    if (!inspectorHostPage && (cross || pending) && e.request.mode === "navigate" && e.request.destination === "document") return true;
  }
  /* 2026-12-03 seventh live escape (Xylene #299): with the gate fully
     disarmed (empty durable store and no registration - every delivery
     channel lost), a clientless top-level document load of a ROOT
     path is not covered below (the ladder excludes the root) and is
     served, resting the user on this origin's root. A clientless
     initiator is exclusively the split-shell shape (a genuine
     standalone top window is same-origin and controlled, so its
     navigations carry a client id), so when such a navigation carries
     a decodable engine-route referrer (a pane's own URL), recapture
     it and let the fold's registration wait + boot-page ask return
     the user to the app shell. Browser-initiated (address bar) root
     loads carry no referrer and stay served; a controlled initiator
     keeps the standalone pass-through; an armed gate (even a
     same-origin embedder) keeps the loop guard above. The fallback
     fold to the scope root cannot loop here: the re-request's
     referrer is this origin's root, which does not decode as an
     engine route. */
  /* 2026-12-04 tenth live escape (Xylene #299): a window the engine
     parked on the bounce page must never be served the shell by its own
     reload or F5. The bounce client carries no context and is never a
     nested pane, so without this arm its root reload fell through the
     ladder (the root is excluded) and served the SPA at the content
     root. Recapture it back to the bounce page, or to the fold once an
     embedder has been learned. */
  if (
    !embedderGateActive() &&
    e.clientId &&
    bounceClients.has(e.clientId) &&
    e.request.mode === "navigate" &&
    e.request.destination === "document" &&
    (url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html")
  ) return true;
  /* 2026-12-03 ninth live escape (Xylene #299): the arm above covered
     only CLIENTLESS root loads; a pane breaking out via top.location to
     the content root carries its own client id, so while the gate was
     disarmed the root load was served and the user rested on the
     forbidden URL. A nested-pane initiator (subframe-stamped VCTX
     context) can never legitimately navigate the top window to a root
     path - only a top-level window navigates itself - so recapture that
     shape too, gate or no gate. */
  if (
    !embedderGateActive() &&
    e.request.mode === "navigate" &&
    e.request.destination === "document" &&
    (url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html") &&
    ((!e.clientId && !!e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) ||
      initiatorIsNestedPane(e))
  ) return true;
  if (isStrayTopLevelLoad(e.request.method, e.request.mode, e.request.destination, url.pathname, url.search, scopeRoot)) {
    if (strayTopLevelAttributed(e, url)) return false;
    return true;
  }
  return false;
}

/** Reconstruct the real destination the page aimed at: the unambiguous
    live window home (a single proxied tab names the origin the page
    built the URL against), else the raw engine URL - the pane realm
    arms re-resolve that shape when it reopens as a tab. */
function strayRecoverBase(url: URL): string | null {
  const wctx = unambiguousWindowContext(VCTX);
  if (wctx && wctx.currentUrl) return wctx.currentUrl;
  return null;
}

/** The boot page (/zlsw-register) is a live oracle for the embedder
    origin: it derives appOrigin from its referrer before the ack
    (the Xylene fifth follow-up) and stays embedded for the life of
    the shell tab. Its registration posts are single-shot and can be
    lost entirely - no active worker at post time, a mid-session
    worker swap, a stripped referrer - which is how the sixth live
    escape folded a stray top-level load onto this origin's root with
    the registration wait expired and the durable store empty (Xylene
    #299, 2026-12-03). Ask the boot page client directly, bounded; a
    cross-origin https reply is returned so the caller can register
    it (setEmbedderOrigin mirrors to the embedderstore, so the gate
    self-heals for every later navigation). No boot page, a
    same-origin reply, garbage or a timeout returns null and keeps
    the honest standalone scope-root fold. */
async function askBootPageEmbedder(): Promise<string | null> {
  try {
    /* 2026-12-03 eighth live escape: a single matchAll scan misses a
       boot page that is mid-reload or not yet listed after a worker
       swap, and one missed scan fails the whole ask, resting the fold
       on the scope root. Rescan within the ask budget instead: each
       pass lists window clients and asks every boot page found; a
       valid cross-origin https reply ends the loop immediately, and a
       refused, malformed or same-origin reply from one boot client
       just moves to the next. */
    const deadline = Date.now() + strayAskBudgetMs;
    while (Date.now() < deadline) {
      const remain = deadline - Date.now();
      const wins = await raceBoot(
        self.clients.matchAll({ includeUncontrolled: true, type: "window" }),
        "boot page scan",
        remain,
      );
      for (const c of wins ?? []) {
        try {
          if (c.type !== "window") continue;
          if (new URL(c.url, self.location.origin).pathname !== "/zlsw-register") continue;
          const left = deadline - Date.now();
          if (left <= 0) break;
          const ch = new MessageChannel();
          const reply = new Promise<string | null>((resolve) => {
            ch.port1.onmessage = (ev: MessageEvent) => {
              try {
                const d = ev.data as { ok?: boolean; origin?: unknown };
                resolve(d && d.ok === true && typeof d.origin === "string" ? d.origin : null);
              } catch {
                resolve(null);
              }
            };
            setTimeout(() => resolve(null), left);
          });
          c.postMessage({ type: "zl:askEmbedder" }, [ch.port2]);
          const o = await raceBoot(reply, "boot page embedder ask", left).catch(() => null);
          if (!o || !/^https:\/\/[^/]+$/.test(o)) continue;
          if (new URL(o).origin === self.location.origin) continue;
          return o;
        } catch {
          /* unreadable client: skip */
        }
      }
      const wait = Math.min(strayAskPollMs, Math.max(0, deadline - Date.now()));
      await new Promise((r2) => setTimeout(r2, wait));
    }
    return null;
  } catch {
    return null;
  }
}
/** Tenth live escape (Xylene #299): the bounce page asks the worker to
    LEARN the embedder (the zl:getEmbedder poll is a pure read of
    in-memory state, so a disarmed gate answers null forever). Runs the
    bounded boot-page ask and registers any cross-origin https reply
    durably (setEmbedderOrigin mirrors to the embedderstore), so a
    multi-tab session self-heals and the page's next poll leaves for the
    shell. Returns the origin it learned, or null. */
export async function learnEmbedderFromBootPage(): Promise<string | null> {
  const known = getEmbedderOrigin();
  if (known) return known;
  /* Sixteenth live escape (Xylene #299, 2026-12-05, live pin 277):
     re-run the deployment-config seed here as well. A cold origin
     server can outlast the activate-time and recapture-time seeds, and
     the boot-page ask below is dead in exactly that window (the shell
     tab died with the breakout), so the /build truth is the only healer
     left for a parked bounce page. */
  await ensureSplitConfigSeededDeep();
  const seeded = getEmbedderOrigin();
  if (seeded) return seeded;
  const asked = await askBootPageEmbedder();
  if (asked) {
    setEmbedderOrigin(asked);
    return getEmbedderOrigin();
  }
  return null;
}

/** Ninth live escape (Xylene #299): self-healing page served for a
   ROOT-path stray top-level load when no embedder origin can be learned.
   It polls zl:getEmbedder over a MessageChannel and leaves for the
   embedder origin as soon as one is known. Tenth live escape
   (2026-12-04): the old 30s location.reload() was itself the escape -
   a reload of this page is a root load from a context-less client the
   engine then served as the SPA shell at the content root. The page
   now NEVER reloads: it keeps polling, asks the worker to LEARN the
   embedder every few seconds (zl:learnEmbedder runs the bounded
   boot-page ask and registers the reply durably, healing multi-tab
   sessions), and after 15s falls back to history.back() - the honest
   exit back to wherever the user came from (the shell tab); a no-op
   when there is no previous entry, and the poll keeps running either
   way. The worker side re-bounces the page's own reload or F5 (the
   bounceClients arm in the gate), so no path rests the user on the
   content root. */
const ZL_ROOT_BOUNCE_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Returning to the app</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d10;color:#d7dce2;font:15px/1.5 system-ui,sans-serif">Returning to the app&hellip;<script>
(async () => {
  const ask = () => new Promise((res) => {
    try {
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (!sw) { res(null); return; }
      const ch = new MessageChannel();
      const to = setTimeout(() => res(null), 3000);
      ch.port1.onmessage = (ev) => { clearTimeout(to); res(ev.data); };
      sw.postMessage({ type: "zl:getEmbedder" }, [ch.port2]);
    } catch { res(null); }
  });
  /* Fire-and-forget: the worker side runs the bounded boot-page ask
     and registers the reply durably; the cheap poll above picks the
     origin up as soon as it lands. */
  const learn = () => new Promise((res) => {
    try {
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (!sw) { res(null); return; }
      const ch = new MessageChannel();
      const to = setTimeout(() => res(null), 3000);
      ch.port1.onmessage = (ev) => { clearTimeout(to); res(ev.data && typeof ev.data.origin === "string" ? ev.data.origin : null); };
      sw.postMessage({ type: "zl:learnEmbedder" }, [ch.port2]);
    } catch { res(null); }
  });
  const t0 = Date.now();
  let lastLearn = 0;
  let lastBack = 0;
  for (;;) {
    const r = await ask();
    const o = r && typeof r.origin === "string" ? r.origin : "";
    if (o.indexOf("https://") === 0) {
      try { if (new URL(o).origin !== location.origin) { location.replace(new URL("/", o).href); return; } } catch {}
    }
    const now = Date.now();
    if (now - lastLearn > 5000) {
      lastLearn = now;
      /* Fifteenth live escape (Xylene #299, 2026-12-05, live pin 276):
         consume the learn reply directly - the worker registers the
         origin durably (swstate) and answers it - so the page leaves
         for the shell on the same tick instead of waiting for the next
         zl:getEmbedder poll. */
      const learned = await learn();
      if (learned && learned.indexOf("https://") === 0) {
        try { if (new URL(learned).origin !== location.origin) { location.replace(new URL("/", learned).href); return; } } catch {}
      }
    }
    /* The honest exit when no embedder can ever be learned (a
       single-tab session whose boot page died with the shell tab):
       the user came from somewhere - the shell tab - so return them
       there. A no-op when there is no previous entry (a popup), and
       the poll keeps running either way. NEVER reload: a reload of
       this page is a root load from a context-less client and the
       engine served it as the shell at the content root (the tenth
       live escape). */
    if (now - t0 > 15000 && now - lastBack > 15000) { lastBack = now; try { history.back(); } catch {} }
    await new Promise((r2) => setTimeout(r2, 500));
  }
})();
</script>`;

/** The recapture response: post the destination to the shell window
    (zlescape, the #416 channel) and fold this window with one 302 to
    the shell root, or to the embedder origin root when a split-origin
    shell registered itself. */
export async function recaptureStrayTopLevel(e: FetchEvent): Promise<Response> {
  const url = new URL(e.request.url);
  const scopeRoot = new URL(self.registration.scope).pathname;
  const stid = DIAG.trace(e.resultingClientId || e.clientId);
  let strayDest = url.href;
  const base = strayRecoverBase(url);
  if (base) {
    try {
      const d = new URL(url.pathname + url.search, base).href;
      if (/^https?:$/i.test(new URL(d).protocol)) strayDest = d;
    } catch {
      /* keep the raw engine URL */
    }
  }
  /* Find the shell window: the replaced client when there is one,
     else any live top-level window parked on the shell root. */
  let shellWin = null as null | Awaited<ReturnType<typeof self.clients.get>>;
  const replacesRaw = (e as FetchEvent & { replacesClientId?: string }).replacesClientId;
  const isShellUrl = (raw: string): boolean => {
    try {
      const cu = new URL(raw, self.location.origin);
      return cu.origin === self.location.origin && (cu.pathname === scopeRoot || cu.pathname === "/index.html");
    } catch {
      return false;
    }
  };
  if (typeof replacesRaw === "string" && replacesRaw !== "") {
    try {
      const c = await raceBoot(self.clients.get(replacesRaw), "stray shell lookup", STRAY_LOOKUP_BUDGET_MS);
      if (c && c.type === "window" && c.url && isShellUrl(c.url)) shellWin = c;
    } catch {
      /* clients.get failed: fall through to the scan */
    }
  }
  if (!shellWin) {
    try {
      const wins = await raceBoot(self.clients.matchAll({ includeUncontrolled: true, type: "window" }), "stray shell scan", STRAY_LOOKUP_BUDGET_MS);
      for (const c of wins ?? []) {
        if (c.type === "window" && c.url && isShellUrl(c.url)) {
          shellWin = c;
          break;
        }
      }
    } catch {
      /* no shell window reachable */
    }
  }
  /* Cold-start fold target (2026-12-02 split-origin root escape):
     wait out the durable embedder restore (bounded) before choosing
     the fold target, so a restarted worker folds a recaptured window
     to the embedder origin from its first fetch instead of resting it
     on this engine origin's root. */
  await raceBoot(embedderRestoreDone(), "embedder restore", STRAY_LOOKUP_BUDGET_MS).catch(() => {
    /* restore settled or failed; read the in-memory value */
  });
  let emb = getEmbedderOrigin();
  /* #832: the fold target is decided by ONE final read of the durable
     embedder origin after every bounded evidence phase, in a fixed
     priority order: the embedderstore restore, then the origin
     server's deployment config (/build splitShellOrigin), then
     in-flight client evidence (a racing registration, then the
     boot-page ask). Durable truth always wins over in-flight client
     evidence, and a registration landing at ANY point inside the total
     bounded window (inside or outside the registration wait) folds the
     same way, so the same escape can no longer fold to different roots
     depending on timing. foldSource names the deciding source for the
     netlog/DIAG rows. (The 2026-12-03 fifth/sixth escapes added the
     registration wait and the boot-page ask; 2026-12-04
     fourteenth/fifteenth added the config seed; #832 makes the order
     durable-first and the decision a single read.) */
  let foldSource = emb ? "embedderstore" : "";
  if (!emb) {
    /* Fourteenth/fifteenth live escape: the deployment config is the
       durable truth - consult it BEFORE the in-flight registration
       wait, so a configured shell decides without waiting out the
       window and beats a racing registration for a different origin. A
       cold origin server must not park the fold on the bounce page at
       the content root, hence the deep retry. */
    await ensureSplitConfigSeededDeep();
    emb = getEmbedderOrigin();
    if (emb) foldSource = "split-config";
  }
  if (!emb && !e.clientId) {
    /* 2026-12-03 fifth live escape: a clientless initiator is
       exclusively the split-shell shape, so wait bounded for a racing
       registration before falling through to the boot-page ask. */
    await raceBoot(embedderRegistered(), "embedder registration", strayEmbedderWaitMs).catch(() => {
      /* no registration in the bound: keep going to the ask */
    });
    emb = getEmbedderOrigin();
    if (emb) foldSource = "registration";
  }
  if (!emb) {
    /* 2026-12-03 sixth/eighth live escape: ask the boot page client,
       rescanning inside the ask budget, as the last in-flight oracle. */
    const asked = await askBootPageEmbedder();
    if (asked) {
      setEmbedderOrigin(asked);
      emb = getEmbedderOrigin();
      if (emb) foldSource = "boot-page";
    }
  }
  /* #832 deciding read: a registration that landed OUTSIDE the wait
     but inside a later bounded phase is durable by now
     (setEmbedderOrigin mirrors to the embedderstore), so it must decide
     the target exactly like one that landed inside the wait. One read,
     one target, regardless of which bounded phase it arrived in. */
  if (!emb) {
    emb = getEmbedderOrigin();
    if (emb) foldSource = "registration";
  }
  if (!foldSource) foldSource = "none";
  /* Fold target: with a registered embedder (the split-origin shell,
     zl:embedderOrigin) the window folds to the SHELL origin root with
     one 302, so the user never rests top-level on the engine/content
     origin (operator rule). Standalone (no embedder registered) keeps
     the same-origin scope root. A cross-origin Location on a
     top-level navigation is followed by the browser natively; it is
     not a site-driven redirect. */
  /* 2026-12-03 ninth live escape: a ROOT-path stray must never be
     folded to the scope root - the 302 target IS the stray URL, so the
     user would rest top-level on exactly the forbidden content root.
     Serve the self-healing bounce page instead when no embedder origin
     could be learned. While the durable restore is still pending the gate
     is armed, the re-request is recaptured by the armed branch and the
     fold self-heals once the restore lands, so the 302 scope-root fold
     stays for that window (pinned by the cold-start test). */
  const rootStray = url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html";
  if (rootStray && !emb && !embedderGateActive()) {
    /* Tenth live escape: remember the client this page is served to, so
       its own reload or F5 is re-bounced (the bounceClients arm in the
       gate) instead of served as the shell at the content root. */
    noteBounceClient(e.resultingClientId || "");
    netLogPush({
      method: e.request.method,
      traceId: stid,
      path: url.pathname + url.search,
      dest: strayDest,
      status: 200,
      rtype: classifyRtype(reqDest(e.request), ""),
      ms: 0,
      bytes: ZL_ROOT_BOUNCE_HTML.length,
      verdict: "escape: root-path stray held on a self-healing bounce page until the embedder origin is known (Xylene #299)",
      transport: "engine",
      detail: { internalUrl: "self-healing bounce page", ttfb: 0, foldSource },
    });
    return new Response(ZL_ROOT_BOUNCE_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  let foldTarget = scopeRoot;
  if (emb) {
    try {
      const eo = new URL(emb);
      if (eo.origin !== self.location.origin) foldTarget = new URL(scopeRoot, eo).href;
    } catch {
      /* keep the scope root */
    }
  }
  netLogPush({
    method: e.request.method,
    traceId: stid,
    path: url.pathname + url.search,
    dest: strayDest,
    status: 302,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: 0,
    verdict: "escape: stray top-level content URL recaptured, folded to the shell root (Xylene #299)",
    transport: "engine",
    detail: { internalUrl: foldTarget, ttfb: 0, foldSource },
  });
  DIAG.emit({
    traceId: stid,
    requestId: stid,
    category: "SERVICE_WORKER",
    severity: "info",
    stage: "REQUEST_INTERCEPTED",
    message: "stray top-level content URL recaptured as a tab and folded to the shell root (fold source: " + foldSource + ") (Xylene #299)",
    url: strayDest,
  });
  /* Engine-owned surfaces have no site destination to reopen:
     fold without minting a junk tab (2026-12-03). */
  if (shellWin && !engineOwnedPath(url.pathname)) shellWin.postMessage({ lb: "zlescape", data: { dest: strayDest } });
  return new Response(null, { status: 302, headers: { location: foldTarget } });
}

