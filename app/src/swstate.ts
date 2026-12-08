/* Shared service-worker runtime state, extracted from sw.ts (issue #87:
  modularize sw.ts - extract cookies, sessions, and virtual context
  state). One module-level instance per worker evaluation, exactly the
  lifetime these bindings had as sw.ts module lets; the request engine
  and the control plane consume them through the accessors instead of
  manipulating raw bindings.

  What lives here is the SHARED mutable engine state: the per-client
  virtual-context map, the active
  fingerprint profile (+ its per-site profile cache), the degraded
  flag, the persisted route-shape toggles (https upgrade, navHandles),
  the route key, the per-site interception table and the docCookie
  port registry. Domain logic stays in its own module (cookies.ts,
  session.ts, vctx.ts, downloads.ts, fingerprint.ts); this file only
  owns the live bindings + their narrow accessor surface.

  Recording state (zl:recordStart/Stop) is control-plane-local and
  stays with the control plane. */

import { VCTX_CAP, type VirtualContext } from "./vctx";
import { documentCookieRead } from "./cookies";
import {
  engineBindingError,
  fingerprintScript,
  resolveProfile,
  workerFingerprintScript,
  type FingerprintProfile,
} from "./fingerprint";
import { ruleFor, ruleProfile, siteRules } from "./siteconfig";
import { httpsUpgraded } from "./config";
import { currentEngine } from "./transport";
import { loadEmbedderOrigin, saveEmbedderOrigin } from "./embedderstore";

declare const self: ServiceWorkerGlobalScope;

/* #617: name the RUNNING build at bundle build time. CI stamps
   VITE_ZEOLITE_BUILD_ID (the workflow run id, the same id the dist
   publish step writes into the "engine bundle: build <id>" commit)
   onto the bundle build step, so zl:ping, the doctor KDL, the
   console banner and zl:engineUpdate all distinguish a stale active
   worker from the served bundle. Absent (local, vitest) the version
   stays bare: a build stamp, not a version bump. */
export function withBuildId(base: string, buildId: string | null | undefined): string {
  const b = (buildId ?? "").trim();
  return b ? base + " (build " + b + ")" : base;
}
export const ZEOLITE_BUILD_ID =
  ((import.meta.env.VITE_ZEOLITE_BUILD_ID as string | undefined) || "").trim();
export const ZEOLITE_BASE_VERSION = "3.4.33 Thomsonite";
export const ZEOLITE_VERSION = withBuildId(ZEOLITE_BASE_VERSION, ZEOLITE_BUILD_ID);

/* ---- Per-client virtual contexts (issue #33) ------------------------ */

/* Keyed by FetchEvent clientId. Serving a client's document or worker
   script from a decodable engine route establishes that client's
   context; escaped same-origin paths resolve against it before the
   referrer compat fallback. Memory-only by design: a restarted SW
   starts empty and re-establishes per client (see ./vctx.ts). */
export const VCTX = new Map<string, VirtualContext>();

/* #831: pending per-client context promises. VCTX is written when the
   client's document or worker script is SERVED, so a subresource that
   races the serve reads an empty VCTX and falls to the referrer
   ladder, which can misattribute it. Navigation start arms a pending
   promise for the new client id, every establish seam settles it, and
   subresource handlers await it (bounded) before resolving
   attribution. Fail-closed: a settle with no context, or a budget
   expiry, changes nothing - the ordinary ladder below still runs and
   still fails closed. Memory-only like VCTX, capped the same way. */
export const VCTX_PENDING = new Map<string, Promise<VirtualContext | undefined>>();
const vctxPendingResolvers = new Map<string, (ctx: VirtualContext | undefined) => void>();
export const VCTX_PENDING_BUDGET_MS = 2_000;

export function armVctxPending(clientId: string | undefined): void {
  if (!clientId || VCTX.has(clientId) || VCTX_PENDING.has(clientId)) return;
  if (VCTX_PENDING.size >= VCTX_CAP) {
    const oldest = VCTX_PENDING.keys().next();
    if (!oldest.done && oldest.value !== undefined) {
      VCTX_PENDING.delete(oldest.value);
      vctxPendingResolvers.delete(oldest.value);
    }
  }
  let resolve!: (ctx: VirtualContext | undefined) => void;
  const promise = new Promise<VirtualContext | undefined>((r) => {
    resolve = r;
  });
  VCTX_PENDING.set(clientId, promise);
  vctxPendingResolvers.set(clientId, resolve);
}

/** Settle (and clear) a client's pending context promise; a null ctx
    settles with undefined so awaiters fall through, fail-closed. */
export function settleVctxPending(clientId: string | undefined, ctx: VirtualContext | null): void {
  if (!clientId) return;
  const resolve = vctxPendingResolvers.get(clientId);
  if (!resolve) return;
  vctxPendingResolvers.delete(clientId);
  VCTX_PENDING.delete(clientId);
  resolve(ctx ?? undefined);
}

/** Await a client's pending context promise, bounded by budgetMs;
    returns immediately when no navigation is in flight for the
    client. Never rejects. */
export async function awaitVctxPending(
  clientId: string | undefined,
  budgetMs: number = VCTX_PENDING_BUDGET_MS,
): Promise<void> {
  const pending = clientId ? VCTX_PENDING.get(clientId) : undefined;
  if (!pending) return;
  try {
    await Promise.race([
      pending,
      new Promise<void>((r) => setTimeout(r, budgetMs)),
    ]);
  } catch {
    /* never reject: the caller keeps the ordinary ladder */
  }
}

/** Tests and the kill switch reset. */
export function vctxPendingReset(): void {
  VCTX_PENDING.clear();
  vctxPendingResolvers.clear();
}

/* ---- Degraded flag (finding 5, SW half) ----------------------------- */

/* When a core engine component fails to initialize, record it once so
   zl:ping can report the degraded state instead of a bare ok:true
   that hides the failure. Null = fully operational. */
let engineDegraded: string | null = null;

export function getEngineDegraded(): string | null {
  return engineDegraded;
}

export function setEngineDegraded(reason: string): void {
  engineDegraded = reason;
}

/* ---- Route-shape toggles (#53, #63) ---------------------------------- */

/* Issue #55: base64url of the realm-held opaque route key, loaded in
   the SW's routeReady. null = no key (routeReady not settled yet, or
   storage unavailable) = the legacy codec. */
let routeKeyB64: string | null = null;
/* Issue #53: opt-in engine-side HTTPS upgrade. The live toggle
   persists with the route shape; the pure transform is
   config.ts:httpsUpgraded. Applied at the single destination choke
   point and per redirect hop, so the engine never fetches cleartext
   while it is on. No silent downgrade: a failed https fetch fails
   through the normal error pipeline. */
let httpsUpgrade = true;
/* #63: opt-in refusal of the plaintext ?url= initial navigation.
   Hosts adopt zl:navHandle and flip this so the legacy embed can no
   longer appear browser-visible on the deployment. Persists with the
   route shape; resets to false (legacy accepted) on a teardown/full
   storage wipe, which is the documented migration window. */
let navHandles = false;

export function getRouteKey(): string | null {
  return routeKeyB64;
}

export function setRouteKey(key: string | null): void {
  routeKeyB64 = key;
}

/* #107 phase 2: the embedder (shell) origin the boot page registered
   via zl:embedderOrigin. The stray top-level fold (Xylene #299) uses
   it so a recaptured window folds to the SHELL origin, never rests on
   the engine origin. Xylene #299 follow-up (2026-12-02 live escape):
   the record is mirrored to durable storage (embedderstore) and
   restored at module init, so a restarted worker keeps the stray
   top-level gate from its first fetch instead of running unregistered
   until the boot page's zl:relayLost heal re-posts it. */
let embedderOriginState = "";
let embedderRestorePending = true;
/* 2026-12-03 fifth stray-escape follow-up (Xylene #299): a re-armable
   first-registration signal for the fold. The gate can still be
   unarmed on a fresh origin while the boot page's registration is in
   flight, and a clientless recapture in that window must not fold the
   top onto this engine origin's root (the operator rule is absolute),
   so the fold waits bounded on this signal and re-reads the origin.
   Settled by the durable restore finding a stored origin and by every
   setEmbedderOrigin call; a waiter registered after the origin is
   known resolves immediately. */
let embedderWaiters = new Set<() => void>();
const settleEmbedderWaiters = (): void => {
  const w = embedderWaiters;
  embedderWaiters = new Set();
  for (const resolve of w) resolve();
};

/** Awaitable handle on an embedder origin becoming known: resolves
    immediately when one is already registered, else when the durable
    restore or the next zl:embedderOrigin lands one. The stray
    top-level fold awaits this, bounded, when a clientless recapture
    fires before any embedder is known (Xylene #299, 2026-12-03 fifth
    live escape: the unarmed fold rested the user on the content
    origin root). */
export function embedderRegistered(): Promise<void> {
  if (embedderOriginState !== "") return Promise.resolve();
  return new Promise((resolve) => {
    embedderWaiters.add(resolve);
  });
}

const embedderRestore = loadEmbedderOrigin()
  .then((o) => {
    if (o && !embedderOriginState) {
      embedderOriginState = o;
      settleEmbedderWaiters();
    }
  })
  .catch(() => {
    /* storage unavailable: memory-only, the previous behavior */
  })
  .finally(() => {
    embedderRestorePending = false;
  });
void embedderRestore;

/** Awaitable handle on the module-init durable restore. The stray
    top-level recapture awaits it before choosing a fold target, so a
    cold-started worker does not fold a stray to its own root while
    the embedder record is still in flight (Xylene #299 follow-up,
    2026-12-02 split-origin root escape). */
export function embedderRestoreDone(): Promise<void> {
  return embedderRestore;
}

export function getEmbedderOrigin(): string {
  return embedderOriginState;
}

/** True when the stray top-level gate must recapture EVERY bare-path
    top-level load: an embedder is registered, or the durable restore
    is still pending at cold start (fail closed - a cold-started
    worker must not serve a stray load before it knows whether it is
    embedded). */
export function embedderGateActive(): boolean {
  return embedderOriginState !== "" || embedderRestorePending;
}

export function setEmbedderOrigin(o: string): void {
  embedderOriginState = o;
  settleEmbedderWaiters();
  void saveEmbedderOrigin(o);
}

/* Fourteenth live escape (Xylene #299, 2026-12-04, live pin 266): the
   gate's embedder truth moves from transient CLIENT evidence
   (registration posts, boot-page liveness) to the origin server's
   DEPLOYMENT CONFIG. Every prior escape corner funneled into one
   dependency: once a breakout commits, the shell tab and its boot
   page can die, so bootPageClientLive() answers false forever and
   the escaped window's reloads were re-served (the unhealable
   loop), and any first-serve inside a boot-page-dead or racing
   window passed. /build now carries splitShellOrigin (the
   operator-set ZL_SPLIT_SHELL_ORIGIN); seeding it here arms the
   gate durably from SERVER truth, which no client death can erase.
   Single-flight and bounded; a failure or a standalone answer (no
   field, or the shell is this origin) keeps the gate's current
   truth and the next stray load retries (no negative cache - call
   sites are rare). Never throws. */
let splitConfigSeed: Promise<void> | null = null;
const SPLIT_CONFIG_BUDGET_MS = 3_000;
/* Fifteenth live escape (Xylene #299, 2026-12-05, live pin 276): the
   activate-time seed runs on a 3s budget, and a cold origin server (a
   Render service spun down and woken by the very navigation under
   judgment) can outlast it, so a fresh content origin stayed disarmed
   and the stray oracle failed open to a serve. The stray oracle and
   the recapture fold run on navigation requests, where the browser
   waits on respondWith, so they can afford a much longer, still
   bounded retry against the same deployment config before answering. */
export const SPLIT_CONFIG_SEED_DEEP_MS = 12_000;
let splitConfigSeedDeepMs = SPLIT_CONFIG_SEED_DEEP_MS;
export function splitConfigSeedDeepForTests(ms: number): void {
  splitConfigSeedDeepMs = ms;
}

/* Sixteenth live escape (Xylene #299, 2026-12-05, live pin 277): the
   seed outcome is tri-state now. "unknown" (the /build config was
   unreachable or unreadable within the budget) used to be
   indistinguishable from "standalone" (the config answered and names
   no split shell), and the stray oracle failed open to a serve on it,
   so a cold origin server outlasting the deep budget rested a
   top-level load on the content root. */
export type SplitConfigSeedOutcome = "seeded" | "standalone" | "unknown";
let splitConfigOutcome: SplitConfigSeedOutcome = "unknown";
export function lastSplitConfigSeedOutcome(): SplitConfigSeedOutcome {
  return embedderOriginState !== "" ? "seeded" : splitConfigOutcome;
}

/** Seed the embedder gate from the origin server's deployment config
    (/build splitShellOrigin) when no embedder is registered yet.
    Arms the gate durably (setEmbedderOrigin mirrors to the
    embedderstore) in split mode; a no-op in standalone mode. */
export function ensureSplitConfigSeeded(budgetMs: number = SPLIT_CONFIG_BUDGET_MS): Promise<void> {
  if (embedderOriginState !== "") return Promise.resolve();
  if (splitConfigSeed) return splitConfigSeed;
  splitConfigSeed = (async () => {
    try {
      const fetched = fetch("/build", { cache: "no-store" }).then(
        (r) => r,
        () => null as Response | null,
      );
      const resp = await Promise.race([
        fetched,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), budgetMs)),
      ]);
      if (!resp) {
        /* Sixteenth live escape: an unreachable config is "unknown",
           NOT standalone. */
        splitConfigOutcome = "unknown";
        return;
      }
      /* #790: a definitive 404/405 from the origin server is a
         standalone ANSWER, not an unreachable config. A bare
         zeolite-server deployment (and the standalone e2e harness)
         has no /build route, so the endpoint itself distinguishes the
         deployment shapes: a split deployment serves /build (the
         Xylene pin pipeline verifies it on every origin), an origin
         that answers 404 has no deployment config at all. Treating
         that 404 as "unknown" fail-closed held every fresh-tab
         root load on the bounce page and broke the standalone embed
         client (location-targeting CI red from the sixteenth-escape
         fix, run 47548587857). Timeouts and 5xx stay "unknown" and
         keep failing closed. */
      if (resp.status === 404 || resp.status === 405) {
        splitConfigOutcome = "standalone";
        return;
      }
      if (!resp.ok) {
        /* Sixteenth live escape: an erroring config is "unknown",
           NOT standalone. */
        splitConfigOutcome = "unknown";
        return;
      }
      const cfg = (await resp.json()) as { splitShellOrigin?: unknown };
      const o = typeof cfg?.splitShellOrigin === "string" ? cfg.splitShellOrigin : "";
      /* cross-origin https origin only: a same-origin answer is
         standalone (the shell IS this origin - folding to it would
         loop), and anything else is not a shell */
      if (!/^https:\/\/[^/]+$/.test(o) || o === self.location.origin) {
        splitConfigOutcome = "standalone";
        return;
      }
      splitConfigOutcome = "seeded";
      setEmbedderOrigin(o);
    } catch {
      /* offline or unreadable config: unknown, keep the current truth */
      splitConfigOutcome = "unknown";
    } finally {
      splitConfigSeed = null;
    }
  })();
  return splitConfigSeed;
}

/** Deep variant for navigation-time call sites (the stray oracle and
   the recapture fold): after the shallow attempt, retry the
   deployment-config seed with a much longer bounded budget, so a cold
   origin server still arms the gate instead of failing open. */
export async function ensureSplitConfigSeededDeep(): Promise<SplitConfigSeedOutcome> {
  await ensureSplitConfigSeeded(SPLIT_CONFIG_BUDGET_MS);
  if (embedderOriginState !== "") return "seeded";
  await ensureSplitConfigSeeded(splitConfigSeedDeepMs);
  return lastSplitConfigSeedOutcome();
}

/** Test seam for the fail-closed cold-start window (2026-12-03 second
    stray recurrence): arm or clear the pending flag the module-init
    restore clears for real, so the stray-top-level gate can be
    probed mid-restore. */
export function embedderRestorePendingForTests(pending: boolean): void {
  embedderRestorePending = pending;
}

export function isHttpsUpgrade(): boolean {
  return httpsUpgrade;
}

export function setHttpsUpgrade(on: boolean): void {
  httpsUpgrade = on;
}

/* #556: OPFS spool authorization for over-cap streamed request bodies
   on redirect hops. On by default since the #556 follow-up: the spool
   is the only path that follows a redirect on a body past the memory
   cap, its budgets are hard (per request 256 MiB, live 512 MiB,
   bodyspool.ts), and every failure mode fails the request honestly
   instead of serving a truncated upload. Embedders that refuse
   disk-backed upload staging opt OUT here (zl:config spoolUploads
   false, engine.ts): upload bytes then never reach persistent
   storage. Ephemeral like the other toggles: a worker restart reverts
   to the default, the host re-pushes on boot. */
let spoolUploads = true;

export function spoolUploadsEnabled(): boolean {
  return spoolUploads;
}

export function setSpoolUploads(on: boolean): void {
  spoolUploads = on;
}

/* #556: the replay buffering cap in mebibytes, configurable so a
   memory-constrained embedder can tighten it and the e2e suite can
   exercise the over-cap spool paths at transport-safe sizes. The
   clamp keeps the cap inside the 32 MiB historical default; a
   non-finite value is ignored. Ephemeral like the other toggles. */
let replayCapMb = 32;

export function replayBodyCapBytes(): number {
  return replayCapMb * 1024 * 1024;
}

export function replayCapMbValue(): number {
  return replayCapMb;
}

export function setReplayCapMb(mb: number): void {
  if (!Number.isFinite(mb)) return;
  replayCapMb = Math.min(32, Math.max(1, Math.round(mb)));
}

/* ---- HTTPS-only proceed-anyway (LB #76) ---------------------------- */

/* Hosts the user explicitly allowed over cleartext through the
   error page proceed link (zlHttpOk=1). Ephemeral like the toggle:
   resets on SW restart, the host re-sends the toggle and the user
   can re-allow. A session-scoped user decision, never persisted,
   never silent. */
const httpExempt = new Set<string>();

function hostOf(dest: string): string | null {
  try {
    return new URL(dest).hostname || null;
  } catch {
    return null;
  }
}

export function httpExemptAdd(dest: string): void {
  const h = hostOf(dest);
  if (h) httpExempt.add(h);
}

export function httpExemptHas(dest: string): boolean {
  const h = hostOf(dest);
  if (!h) return false;
  for (const site of httpExempt) {
    if (h === site || h.endsWith("." + site)) return true;
  }
  return false;
}

/** The upgrade choke point with the exemptions folded in: on only
    when the toggle is on, the host is not user-exempt, and the host
    is not potentially trustworthy. */
export function destUpgraded(dest: string): string {
  const h = hostOf(dest);
  if (h && isLoopbackHost(h)) return dest;
  return httpsUpgraded(dest, isHttpsUpgrade() && !httpExemptHas(dest));
}

/* Potentially-trustworthy hosts (localhost, loopback) are never
   upgraded, mirroring browser HTTPS-First semantics: an http://
   loopback origin is already trusted, local embedders and the E2E
   harness run plain-http servers on 127.0.0.1, and no upgrade can
   ever succeed there. Not a policy hole: a remote site cannot make
   the engine treat loopback as anything else. */
function isLoopbackHost(h: string): boolean {
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
    h === "::1" ||
    h === "[::1]"
  );
}

export function navHandlesEnabled(): boolean {
  return navHandles;
}

export function setNavHandles(on: boolean): void {
  navHandles = on;
}

/* Injector phase 2: query-shape committed routes (the opaque token
   rides ?zlNavh=, the real path stays the committed pathname).
   Always on by default; a host zl:config can still opt a deployment
   out. Ephemeral like navHandles: resets on SW restart, the host
   re-sends its choice on boot. */
let queryRoutes = true;

export function queryRoutesEnabled(): boolean {
  return queryRoutes;
}

export function setQueryRoutes(on: boolean): void {
  queryRoutes = on;
}

/* COI stamp arm: a host deployment that runs cross-origin isolation
   (COOP/COEP on its top documents, e.g. a split-origin proxy shell)
   needs the engine's own frame documents to carry COEP as well, or
   proxied pages never join the isolated cluster and the
   SharedArrayBuffer class stays unavailable under the engine. When
   armed, withCorp stamps the full isolation set (COOP: same-origin,
   COEP: credentialless) alongside the CORP stamp: an isolated
   embedder rejects CORP-only frame documents with
   ERR_BLOCKED_BY_RESPONSE (#749). Off by default; a host zl:config
   push arms it. Persists with the route shape (route-config coi,
   #749): an idle-killed worker restores it on restart instead of
   silently disarming isolation under pages that expect it; the
   host can still disarm by pushing coi: false (write-through). */
let coiArmed = false;

export function coiEnabled(): boolean {
  return coiArmed;
}

export function setCoi(on: boolean): void {
  coiArmed = on;
}

/* Debugger wave, slice 3 (#717 discriminator): opt-in upstream
   request-body prefix capture. Off by default; a host zl:config push
   arms it. Ephemeral like navHandles: a worker restart reverts it, the
   host re-sends its choice on boot. When armed, request.ts records the
   first 16KB of the outgoing body (post-surgery, the bytes actually
   sent upstream) onto the netlog row, redacted at netLogPush time by
   redactSecrets. One-shot ReadableStream bodies are skipped: reading
   them would consume the stream. */
let bodyCaptureArmed = false;

export function bodyCaptureEnabled(): boolean {
  return bodyCaptureArmed;
}

export function setBodyCapture(on: boolean): void {
  bodyCaptureArmed = on;
}

/* #609: strict opaque custody. Off (the default): a keyless worker
   still answers mints with browser-decodable legacy routes - the
   documented compat mode. On: a keyless worker refuses a mint
   with a named reason instead of silently downgrading custody,
   and every fallback that serves a non-opaque shape under strict
   mode records an opacity-downgrade diagnostic row naming the
   site. Persists with the other route-shape choices
   (route-config strict-opacity). */
let strictOpacity = false;

export function strictOpacityEnabled(): boolean {
  return strictOpacity;
}

export function setStrictOpacity(on: boolean): void {
  strictOpacity = on;
}

/* #211 (LobsterBrowse): zl:reloadBypass arms a one-shot page-cache
   bypass consumed by the next document GET (the embedder's
   Reload-and-bypass-cache). Ephemeral: resets on SW restart. */
let reloadBypass = false;

export function reloadBypassArmed(): boolean {
  return reloadBypass;
}

export function setReloadBypass(on: boolean): void {
  reloadBypass = on;
}

/* Lazy images (always on, #413): the rewriter injects
   loading="lazy" on <img> tags that lack one, so below-the-fold
   images defer until they approach the viewport. Ephemeral like
   adblock: resets on SW restart, so the module default itself
   carries the intent - a host zl:config stays the runtime
   opt-out. */
let imageLazy = true;

export function isImageLazy(): boolean {
  return imageLazy;
}

export function setImageLazy(on: boolean): void {
  imageLazy = on;
}

/* #487 phase 4: the LEARNED literal-pass demotion is opt-in (default
   off). Evidence recording (#487 phase 3) is observe-only and always
   on; this flag only gates whether corroborated evidence may change
   behavior. Ephemeral like imageLazy: resets on restart, the host
   zl:config is the runtime switch (and the kill switch). */
let adaptiveTransit = false;

export function adaptiveTransitEnabled(): boolean {
  return adaptiveTransit;
}

export function setAdaptiveTransit(on: boolean): void {
  adaptiveTransit = on;
}

/* #456 gate 4: automatic #432-class location targeting. ON by
   default per the issue's hybrid design: corroborated own-404
   evidence (>= 2 distinct loads AND observed location reads, the
   store in ./location-targeting) opts an origin into the bounded,
   fail-open hybrid location pass; an explicit siteconfig rule still
   wins. The switch is the host kill switch (zl:config
   locationTargeting). Ephemeral like imageLazy: resets on SW
   restart, so the module default itself carries the intent. */
let locationTargeting = true;

export function locationTargetingEnabled(): boolean {
  return locationTargeting;
}

export function setLocationTargeting(on: boolean): void {
  locationTargeting = on;
}

/* ---- Per-site route table ------------------------------------------ */

/** Sites the user disabled for this engine. Keyed by registrable-ish
    host suffix (match on hostname or any parent domain). */
const disabledSites = new Set<string>();

export function siteDisabled(target: string): boolean {
  let host: string;
  try {
    host = new URL(target).hostname;
  } catch {
    return false;
  }
  for (const site of disabledSites) {
    if (host === site || host.endsWith("." + site)) return true;
  }
  return false;
}

/** zl:siteRoute: enable or disable interception for one site. */
export function setSiteEnabled(site: string, enabled: boolean): void {
  if (!enabled) disabledSites.add(site);
  else disabledSites.delete(site);
}

/* ---- Download registry ----------------------------------------------- */

/* #90: the download registry instance (DL) now lives in ./downloads.ts
   with its domain logic - the downloads subsystem owns its own state.
   initReady loads it, the request engine feeds it through the
   adoptResponse seam, and the control plane lists and cancels entries
   by importing it from ./downloads directly. */

/* ---- Fingerprinting resistance (1.8 Telluride) ----------------------- */

/* The active profile is compiled once into the document init script
   and mirrored onto the upstream wire (User-Agent, Accept-Language).
   Null = fully native surfaces, the honest default. Resets on SW
   restart, like the other host toggles; a rejected profile never
   changes active state. */
let fpProfile: FingerprintProfile | null = null;
let fpScript: string | null = null;
/* 2.3 Selenide: the same profile compiled for worker contexts
   (WorkerNavigator + OffscreenCanvas; documents keep fpScript). */
let fpWorkerScript: string | null = null;

export function getFpProfile(): FingerprintProfile | null {
  return fpProfile;
}

export function getFpScript(): string | null {
  return fpScript;
}

export function getFpWorkerScript(): string | null {
  return fpWorkerScript;
}

export function setFingerprint(profile: unknown): { ok: true; profile?: FingerprintProfile } | { ok: false; error: string } {
  if (profile === null || profile === undefined) {
    fpProfile = null;
    fpScript = null;
    fpWorkerScript = null;
    return { ok: true };
  }
  try {
    const p = resolveProfile(profile);
    /* #71: a profile bound away from the live engine is refused with
       a reason (same refusal pattern as contradictory profiles), not
       silently applied under a different TLS stack. The live engine
       is the one zl:transport reports / switches on next init. */
    const bindErr = engineBindingError(p, currentEngine());
    if (bindErr) return { ok: false, error: bindErr };
    fpProfile = p;
    fpScript = fingerprintScript(p);
    fpWorkerScript = workerFingerprintScript(p);
    return { ok: true, profile: p };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/* #80: per-site FingerprintProfiles are siteconfig DATA. Resolved and
   compiled once per host, then cached for the SW lifetime (the rules
   fetch is already memoized). The global zl:fingerprint profile wins
   over site data; invalid or engine-mismatched site data degrades to
   null and never blocks a request. */
type SiteFp = { p: FingerprintProfile; script: string; workerScript: string } | null;
const siteFpCache = new Map<string, { p: FingerprintProfile; script: string; workerScript: string } | null>();
export async function siteProfileFor(target: string): Promise<SiteFp> {
  let host = "";
  try {
    host = new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (siteFpCache.has(host)) return siteFpCache.get(host) ?? null;
  const p = ruleProfile(ruleFor(await siteRules(), target), currentEngine());
  const entry = p ? { p, script: fingerprintScript(p), workerScript: workerFingerprintScript(p) } : null;
  /* shortcut: wholesale clear at the cap, entries recompute cheaply */
  if (siteFpCache.size >= 512) siteFpCache.clear();
  siteFpCache.set(host, entry);
  return entry;
}

/* ---- docCookie port registry (#35) ----------------------------------- */

/* The page's synchronous document.cookie getter serves an optimistic
   copy refreshed over the zl:docCookie port; a Set-Cookie admitted on
   a proxied fetch/XHR response used to stay invisible until the
   page's next read. The fetch path pushes the fresh jar view over
   the same port right after admission. Keyed by client id, one LIST
   of ports per client (#108: a guarded same-origin child realm
   shares its parent's client id; its registration must not evict the
   parent's port, the push reaches every document of the client);
   capped so a page that keeps re-opening docCookie channels cannot
   grow the map without bound (the oldest client is dropped, its
   ports simply stop receiving pushes - reads still refresh on
   demand). */
const docCookiePorts = new Map<string, Array<{ port: MessagePort; page: string }>>();
const DOC_COOKIE_PORTS_CAP = 128;
/* #253: one noisy page could grow its own port list without bound
   while staying under the distinct-client cap; the per-client cap
   evicts that client oldest port (closed, so the page channel
   reports dead instead of silently going quiet). 16 covers every
   real multi-document shape. */
/* ponytail: raise only with a real page that legitimately holds more
   live docCookie channels for one client. */
const DOC_COOKIE_PORTS_PER_CLIENT = 16;

export function pushDocCookieView(clientId: string): void {
  const list = clientId ? docCookiePorts.get(clientId) : undefined;
  if (!list) return;
  for (let i = list.length - 1; i >= 0; i--) {
    try {
      list[i].port.postMessage({ ok: true, cookie: documentCookieRead(list[i].page, clientId) });
    } catch {
      /* port closed: that document is gone; drop its entry, the
         client's other documents keep receiving pushes */
      list.splice(i, 1);
    }
  }
  if (!list.length) docCookiePorts.delete(clientId);
}

/** zl:docCookie: keep the port so the fetch path can push jar updates
    (Set-Cookie on a proxied response) into this client's optimistic
    document.cookie copy. Cap-aware: past the limit the oldest client
    is dropped first. #108: a guarded child realm registers a second
    port under the SAME client id; the registry appends, never
    replaces. */
export function registerDocCookiePort(clientId: string, port: MessagePort, page: string): void {
  let list = docCookiePorts.get(clientId);
  if (!list) {
    if (docCookiePorts.size >= DOC_COOKIE_PORTS_CAP) {
      const oldest = docCookiePorts.keys().next();
      if (!oldest.done && oldest.value !== undefined) docCookiePorts.delete(oldest.value);
    }
    list = [];
    docCookiePorts.set(clientId, list);
  }
  /* #253: per-client cap; the eviction is this client oldest
     registration, not another client. */
  if (list.length >= DOC_COOKIE_PORTS_PER_CLIENT) {
    const evicted = list.shift();
    if (evicted) {
      try {
        evicted.port.close();
      } catch {
        /* already closed */
      }
    }
  }
  list.push({ port, page });
}

/* #725: nav-realm-resolved destinations, keyed by the resulting
   client id. An adopted same-origin subframe (the /_/bscframe
   realm) has a committed URL no codec decodes, so the virtual
   origin reply fails closed for it; the #708 seam that resolved
   its true destination records it here. Worker memory only: a
   restart wipes it and such realms keep the native view. */
const REALM_ORIGIN_CAP = 256;
const realmOrigin = new Map<string, string>();

export function recordRealmOrigin(clientId: string, dest: string): void {
  let origin = "";
  try {
    const u = new URL(dest);
    if (u.protocol === "https:" || u.protocol === "http:") origin = u.origin;
  } catch {
    return;
  }
  if (!clientId || !origin) return;
  realmOrigin.delete(clientId);
  realmOrigin.set(clientId, origin);
  if (realmOrigin.size > REALM_ORIGIN_CAP) {
    const oldest = realmOrigin.keys().next().value;
    if (oldest !== undefined) realmOrigin.delete(oldest);
  }
}

/** The recorded realm origin for a client, or null. LRU touch on
    read; bounded and fail-closed. */
export function realmOriginFor(clientId: string | null | undefined): string | null {
  if (!clientId) return null;
  const v = realmOrigin.get(clientId);
  if (v === undefined) return null;
  realmOrigin.delete(clientId);
  realmOrigin.set(clientId, v);
  return v;
}

/** Tests and the kill switch reset. */
export function realmOriginReset(): void {
  realmOrigin.clear();
}
