/* Control plane: page + extension message dispatch.
 * Extracted from sw.ts (issues #85, #90, #91). Core zl: handling lives here;
 * extension-facing zl: messages are forwarded to ./extensions/control. */

import { buildNavHandleUrl, buildNavSetUrl, currentPrefix, decodeClientUrl, decodeCommittedHandle, encodeDest, encodeNavHandle, mintableDest, NAVH, NAVH_TTL_MS, queryHandlePathShaped, recoverJoinedPath, recoverSchemeGlued, setScheme, validSchemePrefix, routeCodec } from "./codec";
import { navGet, navPut } from "./navstore";
import type { JarConflictRule } from "./cookies";
import { cookieStoreOp, documentCookieRead, documentCookieWrite, flushJarPersist, jarClear, jarClearScope, jarClientHasRoot, jarEnumeration, jarMerge, jarProfileState, jarReplace, jarSnapshot, inheritJarClient, markJarClientUnbound, registerJarNavHandle, setJarProfile, setSameSitePolicy } from "./cookies";
import type { FacadeCookie } from "./cookies";
import { PAGE_MESSAGES, isProxiedClientId, senderIsHostPage, senderIsProxiedPath } from "./cpgate";
import { armNavLoopBypass } from "./navloop";
import { handleCosmeticTokens } from "./cosmetic-tokens";
/* #550 ship 2: strict privacy mode state (zl:privacy, host-only). */
import { isStrictPrivacy, setStrictPrivacy, STRICT_REFUSED } from "./privacy";
import { GUEST_SCRIPT_MAX, guestRegisterHost, guestSpawn, guestTerminate, guestTerminateAll, guestUnregister, requestGuestHost, type GuestPortLike } from "./kernel/guests/executor";
/* #477: canonical registration identity; inputs from untrusted pages
   pass the verified-client gates first (dispatch, below). */
import { canonicalGuestRegistration } from "./kernel/guests/registration";
import { buildDoctor, doctorKdl, observeDoctorBoot, probeDoctorAssets } from "./doctor";
import { experimentalSnapshot, selectExperimental } from "./experimental-flags";
import { primaryWispUrl } from "./config";
import { clearWispAuth, configureWispAuth, wispAuthStatus } from "./wisp-auth";
import { transportState } from "./transport-lifecycle";
import { policyDoctorState } from "./policy";
import { rulesDoctorState } from "./rules";
import { siteconfigDoctorState } from "./siteconfig";
import { DIAG, allowPageError, traceClient } from "./diag";
/* #711 C0: lag stats for the zl:getDiag piggyback. */
import { loopLagStats } from "./looplag";
/* #451: the bounded per-attempt captcha trace snapshot (zl:captchaTrace). */
import { CAPTCHA_TRACE } from "./captcha-trace";
import { buildCompatibilityReport, compatibilityKdl } from "./compat-debugger";
/* #90: the download registry instance lives in ./downloads; the
   control plane lists and cancels entries through the subsystem. */
import { DL } from "./downloads";
import { EXT_CONTROL_TYPES, dispatchExtControl } from "./extensions/control";
import { MODULE_CONTROL_TYPES, dispatchModuleControl } from "./modules/control";
import { ALARMS } from "./extensions/alarms";
import { BOOKMARKS } from "./extensions/bookmarks";
import { HISTORY } from "./extensions/history";
import { DNR } from "./extensions/dnr";
import { extensions } from "./extensions/manager";
import { setBrowsingDataCacheDropper, setBrowsingDataDownloadClear, setBrowsingDataGuestTerminator } from "./extensions/browsingdata";
/* #520/#179: the extension browsingData cookie clear drops the page
   cache exactly like zl:clearJar; the dropper is wired here because
   the extensions subsystem must not import the request pipeline. */
setBrowsingDataCacheDropper(pageCacheClear);
/* #593: the attachment download ring and the guest kernel live
   outside the extensions leaf; their clears mount here too, the
   cacheDropper pattern. */
setBrowsingDataDownloadClear((filter) => DL.clearHistory(filter));
setBrowsingDataGuestTerminator(() => guestTerminateAll());
/* #594: re-arm the persisted alarm table at worker boot; a broken
   store degrades honestly to in-memory alarms (hydrate never
   throws). */
void ALARMS.hydrate();
/* #520: hydrate the persisted per-extension bookmark trees at worker
   boot; a broken store degrades honestly to in-memory trees (hydrate
   never throws). */
void BOOKMARKS.hydrate();
/* #520: hydrate the persisted visit-history store at worker boot; a
   broken store degrades honestly to in-memory records (hydrate never
   throws). */
void HISTORY.hydrate();
/* #521: hydrate persisted declarativeNetRequest dynamic rules and
   enabled static-ruleset snapshots at worker boot, and expose the
   live extension view (enabled state, host permissions, declared
   rulesets) to the DNR matcher over the manager singleton. A missing
   provider or a broken store degrades to no rules, never a failed
   request. */
DNR.setPermProvider(() =>
  extensions.list().map((rec) => ({
    id: rec.id,
    hosts: [...rec.hostPermissions],
    withHostAccess: rec.permissions.includes("declarativeNetRequestWithHostAccess"),
    enabled: rec.enabled,
    staticRulesets: (rec.declarativeNetRequest?.ruleResources ?? []).map((rs) => ({ ...rs })),
  })),
);
void DNR.hydrate();
import { pageClientOf } from "./extensions/serve";
import type { UiTab } from "./extensions/tabs";
import { TABS } from "./extensions/tabs";
import { netLogCursor, netLogGeneration, netLogSince } from "./netlog";
import { domInspectAuthorize, domInspectRevoke, domInspectRequest } from "./dom-inspect";
import { senderVirtualOrigin } from "./origin";
import type { RecordingState } from "./recording";
import { beginRecording, finishRecording } from "./recording";
import { ghosteryListFetch, pageCacheClear, rehydrateClientContext, virtualHcaptchaFrameFragment } from "./request";
import { acceptLanguageValue } from "./origin";
import { setRulesEnabled, setSiteOverrides } from "./rules";
import { decryptSession, encryptSession } from "./session";
import { VCTX, ZEOLITE_VERSION, adaptiveTransitEnabled, ensureSplitConfigSeededDeep, getEngineDegraded, getFpProfile, isHttpsUpgrade, isImageLazy, locationTargetingEnabled, navHandlesEnabled, queryRoutesEnabled, realmOriginFor, registerDocCookiePort, setAdaptiveTransit, setEmbedderOrigin, getEmbedderOrigin, setFingerprint, setHttpsUpgrade, setImageLazy, setLocationTargeting, setNavHandles, setQueryRoutes, setBodyCapture, bodyCaptureEnabled, setCoi, setReloadBypass, setSiteEnabled, setReplayCapMb, replayCapMbValue, setSpoolUploads, spoolUploadsEnabled, setStrictOpacity, strictOpacityEnabled } from "./swstate";
import { adaptiveEvidenceReset, adaptiveEvidenceSnapshot } from "./adaptive-evidence";
import { locationTargetSnapshot, recordSpa404Report } from "./location-targeting";
import { setTracing, tracingSnapshot } from "./tracing";
import { transitStats } from "./transit";
import { relayAvailable, relayRegister } from "./relayfetch";
import { altConfigured, altRegister, currentEngine, engineReady, setPrimaryWisp, setEpoxyUserAgent, setEpoxyIdentityVoice, epoxyIdentityVoiceOf, wispTransport } from "./transport";
import { loadInflight } from "./loadstate";
import { activeStreams } from "./streams-alive";
import { contextOf } from "./vctx";
import { learnEmbedderFromBootPage } from "./stray-toplevel";
import { wsBridge, wsRelayBridge } from "./ws-runtime";
import type { PortLike } from "./wsbridge";
import { wsIdentityHeaders } from "./wsidentity";

declare const self: ServiceWorkerGlobalScope;

/* 1.9 Fullerene: active session recording, when any. */
let rec: RecordingState | null = null;

/* #180 (Injector phase 1): per-message bound for zl:decodeRoutes,
   the anchor read shim's decode oracle. */
const DECODE_ROUTES_MAX = 64;


/* ---- Control plane (Phase 2 + Phase 4) ---------------------------- */

export interface ControlMessage {
  type:
    | "zl:config"
    | "zl:wispAuth"
    | "zl:reloadBypass"
    | "zl:navLoopBypass"
    | "zl:mint"
    | "zl:decodeRoutes"
    | "zl:navHandle"
    | "zl:navRecord"
    | "zl:pageError"
    | "zl:shimError"
    | "zl:rules"
    | "zl:jarProfile"
    | "zl:siteRoute"
    | "zl:teardown"
    | "zl:ping"
    | "zl:getNetLog"
    | "zl:ext"
    | "zl:tabs"
    | "zl:menuClick"
    | "zl:listMenus"
    | "zl:notifyEvent"
    | "zl:actionEvent"
    | "zl:extPage"
    | "zl:openExtPage"
    | "zl:listExt"
    | "zl:getDiag"
    | "zl:exportDiagnostics"
    | "zl:captchaTrace"
    | "zl:doctor"
    | "zl:installExt"
    | "zl:installExtFiles"
    | "zl:extEnable"
    | "zl:extInfo"
    | "zl:extUninstall"
    | "zl:adblock"
    | "zl:tracing"
    | "zl:getTracing"
    | "zl:wsOpen"
    | "zl:docCookie"
    | "zl:cosmeticTokens"
    | "zl:spa404"
    | "zl:navRecord"
    | "zl:pageError"
    | "zl:shimError"
    | "zl:dlIntent"
    | "zl:getVirtualOrigin"
    | "zl:embedderOrigin"
    | "zl:getEmbedder"
    | "zl:downloads"    | "zl:getEmbedder"
    | "zl:learnEmbedder"
    | "zl:downloads"
    | "zl:cancelDownload"
    | "zl:pauseDownload"
    | "zl:resumeDownload"
    | "zl:saveDownload"
    | "zl:downloadState"
    | "zl:exportSession"
    | "zl:importSession"
    | "zl:sameSite"
    | "zl:relayRegister"
    | "zl:guestHost"
    | "zl:guestSpawn"
    | "zl:guestTerminate"
    | "zl:guestRegister"
    | "zl:guestUnregister"
    | "zl:wispRegister"
    | "zl:wispPrimary"
    | "zl:fingerprint"
    | "zl:recordStart"
    | "zl:recordStop"
    | "zl:find"
    | "zl:getJars"
    | "zl:clearJar"
    | "zl:transport"
  | "zl:domInspect"
  | "zl:modulesInstall"
  | "zl:modulesRevoke"
  | "zl:modulesList"
  | "zl:privacy"
  | "zl:loadState";
  /** Experimental selections are preferences only, not security bypasses. */
  experimental?: unknown;
  /** Doctor: the host supplies version/scope expectations; no guessed values. */
  expectedScope?: string;
  expectedVersion?: string;
  /** Opt-in, same-origin HEAD probes for static bundle assets only. */
  probeAssets?: boolean;
  /** Return parseable versioned KDL in addition to typed check data. */
  format?: "kdl";
  extId?: string;
  msg?: unknown;
  /** #542 signed modules: bundle for zl:modulesInstall. */
  module?: unknown;
  /** #542 signed modules: module id, or signer key id for zl:modulesRevokeKey. */
  moduleId?: string;
  keyId?: string;
  /** zl:config: rotate the route prefix. Absent keeps the live
      scheme (#633), like every other knob; the ack echoes it. */
  prefix?: string;
  /** zl:config route scheme. Fixed "b64u" since #32; any other value
      is rejected (mirror removed). Kept optional for old embedders. */
  scheme?: string;
  /** zl:config: opt-in engine-side HTTPS upgrade (#53). Absent keeps
      the persisted choice; the ack echoes the live value. */
  httpsUpgrade?: boolean;
  /** zl:config: opt-in OPFS spool for replaying over-cap streamed
      bodies on redirect hops (#556). Absent keeps the live choice;
      off keeps the documented one-shot cap behavior. */
  spoolUploads?: boolean;
  /** zl:config: the replay buffering cap in MiB (1-32, default 32);
      absent keeps the live choice (#556). */
  replayCapMb?: number;
  /** zl:config: opt-in lazy images; absent keeps the live choice. */
  imageLazy?: boolean;
  /** zl:config: opt-in learned-transit demotion (#487 phase 4);
      absent keeps the live choice; false is the kill switch. */
  adaptiveTransit?: boolean;
  /** zl:config: automatic #432-class location targeting (#456 gate
      4). ON by default; absent keeps the live choice; false is the
      kill switch (an explicit siteconfig rule still wins over the
      learned mark). */
  locationTargeting?: boolean;
  /** zl:config: opt-in refusal of the plaintext ?url= initial
      navigation (#63). Absent keeps the persisted choice (legacy
      ?url= accepted, the migration window); the ack echoes the live
      value. Hosts that navigate via zl:navHandle set this so no
      plaintext embed can appear on the deployment afterwards. */
  navHandles?: boolean;
  /** zl:config: opt-in query-shape committed routes (Injector phase
      2; the committed URL keeps the real path and query, the opaque
      token rides ?zlNavh=). Ephemeral like navHandles: a worker
      restart reverts it, the host re-pushes on boot. */
  queryRoutes?: boolean;
  /** zl:config: opt-in COI parity stamp. On: engine-served responses
      carry COEP: credentialless so proxied frame documents join a
      cross-origin-isolated deployment's cluster (the shell's own
      COOP/COEP come from the origin server). Ephemeral like
      navHandles: a worker restart reverts it, the host re-pushes on
      boot. */
  coi?: boolean;
  /** zl:config: opt-in upstream request-body prefix capture
      (debugger wave slice 3, the #717 discriminator). On: the netlog
      row for each intercepted request records the first 16KB of the
      outgoing upstream body, post-surgery, redacted by redactSecrets
      at netLogPush time. Ephemeral like coi: a worker restart reverts
      it, the host re-pushes on boot. Default off; the request body
      may carry credentials, so a host arms this only for an
      investigation. */
  bodyCapture?: boolean;
  /** zl:config: opt-in strict opaque custody (#609). On: a keyless
      worker refuses zl:mint with a named reason instead of
      answering a browser-decodable legacy route, and every
      fallback that serves a non-opaque shape records an
      opacity-downgrade diagnostic row naming the site. Persists
      with the route shape (strict-opacity); absent keeps the
      persisted choice, the ack and zl:ping echo the live value. */
  strictOpacity?: boolean;
  /** #550 ship 2: strict privacy mode toggle (zl:privacy, host-only). */
  strict?: boolean;
  /** #550 ship 2: the domInspect storage-view grant rides the authorize. */
  storage?: boolean;
  /** zl:mint: navigation-bound mint (the navguard absolute
      location/href writes). Only this caller gets the query-shape
      handle behind the queryRoutes opt-in; the re-emission mints
      stay path-formed - a query handle would expose the real path
      and query in browser-visible records, defeating that seam. */
  nav?: boolean;
  /** zl:transport: engine selection (#64). Absent = a poll; the reply carries the live engine; "libcurl"|"epoxy" switches it on the next init(). */
  engine?: "libcurl" | "epoxy";
  /** zl:rules: default outgoing user-agent for hosts without an
      override (null/absent keeps the browser's own UA). */
  ua?: string | null;
  /** zl:rules: host-app per-site overrides, longest host suffix wins. */
  rules?: Array<{ host: string; adblock?: boolean; ua?: string | null }>;
  site?: string;
  enabled?: boolean;
  /** UI -> SW authoritative tab sync payload. */
  tabs?: UiTab[];
  /** Delta sync cursor for zl:getNetLog. */
  since?: number;
  /** Host-only diagnostic scope. */
  clientId?: string;
  /** #494: only one verified request trace is exportable in V1. */
  traceId?: string;
  /** zl:wispAuth (#496): host-only password credentials for one wisp
      endpoint. Memory-only (a worker restart drops them); the reply
      echoes the redacted status, never the secret. */
  wispAuth?: { op: "set" | "clear"; endpoint?: string; username?: string; password?: string };
  /** zl:wsOpen: page WebSocket bridge destination + protocols. */
  url?: string;
  protocols?: string[];
  /** zl:docCookie / zl:wsOpen origin claim from the page. Bug-scout
      fix: the handlers never trust this field; any proxied page
      could claim another site's origin and reach its jar cookies or
      forge the WS handshake identity. The sender's own client
      route is the only source. Documents what pages still send. */
  origin?: string;
  set?: string;
  /** zl:cancelDownload: registry entry id. */
  id?: string;
  /** zl:exportSession / zl:importSession: blob passphrase. */
  passphrase?: string;
  /** zl:importSession: the encrypted session blob. */
  blob?: unknown;
  /** zl:importSession: "replace" (default) or "merge" (2.2 Arsenide). */
  mode?: "replace" | "merge";
  /** zl:importSession merge conflict rule. */
  rule?: string;
  /** zl:sameSite: jar SameSite policy knob ("off" | "approx"). */
  policy?: unknown;
  /** zl:exportSession: caller-supplied payload, encrypted whole. */
  extra?: unknown;
  /** zl:fingerprint: profile object, or null to return to native. */
  profile?: unknown;
  /** zl:recordStart: caller-supplied recording id. */
  recId?: string;
  /** zl:installExt: packaged (.xpi/.zip) bytes. */
  bytes?: Uint8Array;
  /** zl:installExtFiles: unpacked directory listing, path -> bytes. */
  files?: Array<[string, Uint8Array]>;
  /** zl:find (#29): destination of the addressed page, matched
      SW-side against the client whose route decodes to it. The
      findLoad message posted to the page carries no destination
      (#32: no page-visible surface echoes the target). */
  dest?: string;
  /** zl:find command: search, step or clear. */
  cmd?: "find" | "next" | "prev" | "clear";
  /** zl:find search pattern (cmd "find"). */
  pattern?: string;
  /** zl:find options: caseSensitive, wholeWord and wrap (default
      true), passed through to the page-side finder. */
  options?: { caseSensitive?: boolean; wholeWord?: boolean; wrap?: boolean };
  /** zl:decodeRoutes (#180): route strings from the page's own
      markup; the reply's dests array parallels it. */
  routes?: unknown[];
  /** zl:domInspect (#550): session op. authorize/revoke name a client
      (clientId); snapshot/styles/console relay an inspection request
      to that client's bootstrap bridge. Host-page senders only. */
  op?: "authorize" | "revoke" | "snapshot" | "styles" | "console";
  /** zl:domInspect styles op: the snapshot node index. */
  nodeId?: number;
}

/* #29 (zl:find): the compiled page-side finder ships to the page
   inside the findLoad message. The bundle is a sibling artifact of
   this worker (finder.js, built from src/finder.ts), fetched once
   per SW instance - worker-own fetches never re-enter this fetch
   handler - and cached in the closure. An unavailable bundle answers
   the find command honestly instead of pretending. */
let finderSource: Promise<string | null> | null = null;
/* #377: last profile and UA the host sent; a change clears the page cache. */
let lastFingerprintKey: string | null = null;
let lastRulesUa: unknown = undefined;
function loadFinderSource(): Promise<string | null> {
  finderSource ??= fetch(new URL("finder.js", self.location.href))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  return finderSource;
}

/* Bug-scout fix: control-plane messages used to trust msg.origin, so
   any proxied page could claim another site's origin; jar cookie
   reads and writes via zl:docCookie, a forged per-origin WS handshake
   identity via zl:wsOpen. The sender's real origin is recovered from
   its own client route instead; the claim is never read. Unknown or
   non-proxied senders fail closed (null). */
function senderOrigin(e: ExtendableMessageEvent): string | null {
  const client = e.source;
  if (client && "url" in client) {
    return senderVirtualOrigin(client.url, self.location.origin);
  }
  return null;
}

/* #745: a navset-committed client carries the clean virtual path in
   its own URL, which no codec arm can decode alone, so the guest
   seams' decodeClientUrl-only derivation nulled every such page and
   zl:guestRegister answered "needs a verified page" for a page the
   engine had just served. x.com's onboarding boot treats the failed
   registration as fatal (Sentry envelope + location.reload loop,
   blank login form). Fall back to the serve-time truths the rest of
   the control plane already trusts - the client's VCTX context (the
   full upstream URL), then the #725 realm-origin record - still
   worker-recovered truth, never a page-supplied claim, fail closed. */
function verifiedPageUrl(e: ExtendableMessageEvent): string | null {
  const src = e.source as (Client & { id?: string }) | null;
  if (src && src.url) {
    try {
      const d = decodeClientUrl(new URL(src.url, self.location.origin));
      if (d !== null) return d;
    } catch {
      /* fall through to the serve-time records */
    }
  }
  const sid = src && "id" in src ? src.id : undefined;
  return contextOf(VCTX, sid)?.currentUrl ?? realmOriginFor(sid);
}

/* #745: the guest script fetch must carry the browser-shaped headers
   every engine subresource carries. A bare wisp request (no user-agent,
   no sec-fetch trio) is bot-scored by x.com's edge (403, empty body),
   the registration rejects, and the onboarding boot treats the failed
   register() as fatal: reload loop on a blank form. The virtual page
   registers a same-origin script, so the sec-fetch facts are honest;
   the persona UA and languages win when a profile is active, the
   physical worker UA otherwise. */
export function guestScriptFetchHeaders(): Headers {
  const h = new Headers();
  const profile = getFpProfile();
  h.set(
    "user-agent",
    profile && profile.matchUserAgent !== false ? profile.userAgent : navigator.userAgent,
  );
  h.set("accept", "*/*");
  h.set("accept-language", profile ? acceptLanguageValue(profile.languages) : "en-US,en;q=0.9");
  h.set("sec-fetch-dest", "script");
  h.set("sec-fetch-mode", "same-origin");
  h.set("sec-fetch-site", "same-origin");
  return h;
}

/* Control-plane torture fix: zl:wsOpen forwarded msg.protocols to the
   transport handshake verbatim. The elements are page-controlled,
   and a CRLF-bearing or otherwise non-token string is
   header-injection-shaped input for the vendored ws client; native
   WebSocket throws SyntaxError for exactly these inputs (invalid
   tokens, duplicates). The control seam now enforces the same token
   grammar before the bridge is ever touched. */
const WS_PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,255}$/;
function wsProtocolsValid(protocols: unknown): boolean {
  if (protocols === undefined || protocols === null) return true;
  /* Non-array values keep the documented empty coercion (they can
     never carry an element into the handshake). */
  if (!Array.isArray(protocols)) return true;
  const seen = new Set<string>();
  for (const p of protocols) {
    if (typeof p !== "string" || !WS_PROTOCOL_TOKEN.test(p)) return false;
    if (seen.has(p)) return false;
    seen.add(p);
  }
  return true;
}

/* #755: a zl:wsOpen that fails BEFORE the bridge opens (bad message,
   transport unavailable, unknown ws context) used to answer the page
   port with error+close but emit no DIAG row at all - the bridge's
   bounded WS_OPEN/WS_CLOSE/WS_ERROR events (#664) only exist once
   WsBridge.open runs, so a socket that died at this seam was invisible
   in the diagnostics ring ("no WS_OPEN/WS_CLOSE/WS_ERROR" while the QR
   card spun). This helper keeps the port semantics and adds the same
   bounded events the bridge would have emitted: one WS_ERROR, then one
   abnormal WS_CLOSE. The bridge never sees these connections, so no
   double-emission. */
function wsPreBridgeFail(
  port: MessagePort | null | undefined,
  url: string,
  reason: string,
): void {
  const traceId = DIAG.trace();
  DIAG.failure({
    traceId,
    category: "WEBSOCKET",
    cause: "failure",
    severity: "error",
    stage: "WS_ERROR",
    message: "websocket open failed before the bridge",
    technicalReason: reason,
    url,
  });
  DIAG.failure({
    traceId,
    category: "WEBSOCKET",
    cause: "failure",
    severity: "error",
    stage: "WS_CLOSE",
    message: "websocket closed abnormally",
    technicalReason: "close code 1006: " + reason,
    url,
  });
  try {
    port?.postMessage({ ev: "error", error: reason });
    port?.postMessage({ ev: "close", code: 1006, clean: false });
    port?.close();
  } catch {
    /* a dead port needs no event */
  }
}

/* #35 (browser E2E): docCookie port registry. The page's synchronous
   document.cookie getter serves an optimistic copy refreshed over the
   zl:docCookie port; a Set-Cookie admitted on a proxied fetch/XHR
   response used to stay invisible until the page's next read. The
   fetch path pushes the fresh jar view over the same port right after
   admission. Keyed by client id; capped so a page that keeps
   re-opening docCookie channels cannot grow the map without bound
   (the oldest entry is dropped, its port simply stops receiving
   pushes - reads still refresh on demand). */
/* #41: jar control is host-only. Proxied pages are SW clients too,
   and zl:getJars must never hand one target site every other site's
   cookies: the sender must be a host page (adapter, devtools), not a
   proxied route or nav marker. #48: extension-origin pages are
   extension code, not host pages, so they are untrusted here too. */
function senderIsProxiedPage(e: ExtendableMessageEvent): boolean {
  /* #170: fail closed onto the host-page allowlist: an unparseable,
     cross-origin, opaque or unknown-path sender is never a host
     page, so it gets the proxied-page refusal. */
  const src = e.source as Client | null;
  if (!src || !src.url) return true;
  /* Stored-handle transport: a proxied page's committed URL is host-shaped
     (the nav handle lives in the SW nav store now), so the URL alone
     cannot classify it - the SW-side client registry can. */
  if (isProxiedClientId(src.id)) return true;
  return !senderIsHostPage(src.url, self.location.origin);
}

/* Page-facing control messages and the pathname half of the sender
   gate live in cpgate.ts (extracted for #63 so vitest can pin them). */


export interface ControlDeps {
  ready: Promise<unknown>;
  persistRoute: (...args: any[]) => any;
}

export interface CoreCtx {
  e: ExtendableMessageEvent;
  reply: (data: any) => void;
  port: any;
  persistRoute: (...args: any[]) => any;
}

/* #107 phase 2 (LobsterBrowse split-origin): the embedder origin the
   boot page registered via the zlRegAsk handshake. Memory-only, like
   the relay ports: a worker restart drops it and the boot page
   re-registers on its zl:relayLost heal. zl:embedderOrigin is
   host-only by the #41 gate (not in PAGE_MESSAGES), so no proxied
   page can set it. */
let embedderOrigin = "";

export async function dispatchCore(msg: ControlMessage, ctx: CoreCtx): Promise<void> {
  const { e, reply, port, persistRoute } = ctx;
  const sourceClient = e.source as Client | null;
  const sourceClientId = sourceClient?.id;
  if (sourceClient?.id && sourceClient.url && !jarClientHasRoot(sourceClient.id)) {
    inheritJarClient(sourceClient.id, undefined, sourceClient.url);
    try {
      const sourceUrl = new URL(sourceClient.url);
      if (
        sourceUrl.origin === self.location.origin &&
        senderIsProxiedPath(sourceUrl.pathname, sourceUrl.search) &&
        !jarClientHasRoot(sourceClient.id)
      ) markJarClientUnbound(sourceClient.id);
    } catch {
      /* An opaque/unparseable message source has no recoverable jar. */
    }
  }
  switch (msg?.type) {
    /* Doctor is handled BEFORE boot gating and jar inheritance in
       handleControlEvent. This case is a fail-closed registry guard. */
    case "zl:doctor":
    case "zl:exportDiagnostics":
    case "zl:captchaTrace":
      reply({ ok: false, error: "host-only diagnostic preflight required" });
      break;
    case "zl:relayRegister": {
      /* #137: the embedder registers its relay port. Host-only by the
         #41 gate (not in PAGE_MESSAGES); the port carries policy-
         relayed fetches: zl:fetchRelay out, head/chunk/end/error
         frames back. The ok reply rides the same port, so the
         embedder's handler must tolerate non-relay frames. */
      const rp = e.ports[0];
      if (rp) {
        relayRegister(rp, (msg as unknown as { credits?: unknown }).credits);
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "relay registration needs a port" });
      }
      break;
    }
    case "zl:guestHost": {
      /* #477 wave 1: the guest host page (app/guest-host.html, same
         pattern as zlsw-register) bridges its Worker-creator realm to
         the kernel over this port. Host-only by the #41 gate (not in
         PAGE_MESSAGES): the SW itself cannot create workers
         (suite/e2e/sw-capability.mjs), so guest realms are created
         by this engine-origin page. */
      const gp = e.ports[0];
      if (gp) {
        guestRegisterHost(gp as unknown as GuestPortLike);
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "guest host registration needs a port" });
      }
      break;
    }
    case "zl:guestSpawn": {
      /* #477 wave 1: spawn is a host-only control message. Proxied
         pages still get virtual registrations only (swshim); the
         page register capture is a later phase. */
      const gm = msg as unknown as {
        pageUrl?: unknown;
        scriptURL?: unknown;
        scope?: unknown;
        script?: unknown;
      };
      guestSpawn(
        {
          pageUrl: typeof gm.pageUrl === 'string' ? gm.pageUrl : '',
          scriptURL: typeof gm.scriptURL === 'string' ? gm.scriptURL : '',
          scope: typeof gm.scope === 'string' ? gm.scope : undefined,
          script: typeof gm.script === 'string' ? gm.script : '',
        },
        reply,
      );
      break;
    }
    case "zl:guestTerminate": {
      const gt = msg as unknown as { origin?: unknown };
      guestTerminate(typeof gt.origin === 'string' ? gt.origin : '', reply);
      break;
    }
    case "zl:guestRegister": {
      /* #477 wave 3: a proxied page's virtual register() forwards here
         (swshim). pageUrl is recovered worker-side from the sender's own
         route, never page-supplied, and canonicalGuestRegistration pins
         script and scope to that origin before anything is fetched. The
         script travels the normal policy/transport path and is bounded
         like a host spawn; the realm itself stays network-blind. */
      const gr = msg as unknown as { scriptURL?: unknown; scope?: unknown };
      /* #745: a register outcome belongs to the requesting document.
         Mint a sender trace and attach it to every register DIAG row,
         so the document's scoped ring (and a "this document" export)
         names the exact step that failed; worker-global rows stay
         global, this row is the document's own registration. */
      const grSrc = e.source as (Client & { id?: string }) | null;
      const grTrace =
        grSrc && typeof grSrc.id === "string" && grSrc.id ? DIAG.trace(grSrc.id) : undefined;
      /* #745 pin 277: a receipt row, so a register that hangs between
         receipt and accept/reject still leaves a scoped trace in the
         requesting document's own export. */
      if (grTrace) {
        DIAG.emit({
          traceId: grTrace,
          category: "SERVICE_WORKER",
          severity: "info",
          cause: "unknown",
          message: "guest register received",
          technicalReason:
            typeof gr.scriptURL === "string" && gr.scriptURL ? gr.scriptURL.slice(0, 120) : "no script URL",
        });
      }
      /* #576: every rejection is also a bounded diagnostic, so a
         failed virtual registration is observable in the panel. */
      const grReject = (error: string, technical: string): void => {
        DIAG.emit({
          traceId: grTrace,
          category: "SERVICE_WORKER",
          severity: "warning",
          cause: "failure",
          message: "guest register rejected",
          technicalReason: technical.slice(0, 160),
        });
        reply({ ok: false, error });
      };
      const pageUrl = verifiedPageUrl(e);
      if (!pageUrl || typeof gr.scriptURL !== "string" || !gr.scriptURL) {
        grReject("guest register needs a verified page and a script URL", "no verified page or script URL");
        break;
      }
      let identity: ReturnType<typeof canonicalGuestRegistration>;
      try {
        identity = canonicalGuestRegistration(
          pageUrl,
          gr.scriptURL,
          typeof gr.scope === "string" ? gr.scope : undefined,
        );
      } catch (err) {
        grReject(
          err instanceof TypeError ? err.message : "invalid guest registration",
          "canonicalGuestRegistration rejected the inputs",
        );
        break;
      }
      let script = "";
      try {
        const resp = await ghosteryListFetch(identity.scriptURL, {
          headers: guestScriptFetchHeaders(),
        });
        if (resp.ok) script = await resp.text();
      } catch {
        script = "";
      }
      if (script.length === 0 || script.length > GUEST_SCRIPT_MAX) {
        grReject(
          "guest script fetch failed, empty, or above the size cap",
          identity.scriptURL.slice(0, 120),
        );
        break;
      }
      /* #745 second cause: an idle worker restart empties the kernel's
         host registry and controllerchange never fires for it (the
         relay heal records the same truth), so the guest host page
         never re-registers and this register would reject "no guest
         host page connected" forever - x.com's onboarding boot treats
         that as fatal and reloads the document in a loop. Ask the page
         to reconnect and wait once, bounded; the honest rejection
         still lands when no page answers. */
      if (!(await requestGuestHost())) {
        grReject("no guest host page connected", "guest host reconnect unanswered after idle restart");
        break;
      }
      DIAG.emit({
        traceId: grTrace,
        category: "SERVICE_WORKER",
        severity: "info",
        cause: "unknown",
        message: "guest register accepted",
        technicalReason: identity.origin,
      });
      /* #576: confirm true defers the reply until the kernel sees
         zl:guestSpawned, so the page register() promise settles only
         on a guest realm that is actually running. */
      guestSpawn(
        { pageUrl: identity.origin + "/", scriptURL: identity.scriptURL, scope: identity.scope, script, confirm: true },
        (r) => {
          /* #745: the confirm reply is the spawn handshake outcome (or
             the lazy-reap timeout); record it against the registering
             document so a dead handshake shows in its own export. */
          DIAG.emit({
            traceId: grTrace,
            category: "SERVICE_WORKER",
            severity: r.ok ? "info" : "warning",
            cause: r.ok ? "unknown" : "failure",
            message: r.ok ? "guest spawn confirmed" : "guest spawn not confirmed",
            technicalReason: r.ok ? identity.origin : String(r.error ?? "").slice(0, 160),
          });
          reply(r);
        },
      );
      break;
    }
    case "zl:guestUnregister": {
      /* Re-derive the caller's virtual origin and validate its exact
         registration identity before terminating a guest. */
      const gr = msg as unknown as { scriptURL?: unknown; scope?: unknown };
      const guPage = verifiedPageUrl(e);
      if (!guPage || typeof gr.scriptURL !== "string" || typeof gr.scope !== "string") {
        reply({ ok: false, error: "guest unregister needs a verified page, script URL and scope" });
        break;
      }
      try {
        const identity = canonicalGuestRegistration(guPage, gr.scriptURL, gr.scope);
        guestUnregister(identity.origin, identity.scope, identity.scriptURL, reply);
      } catch (err) {
        reply({ ok: false, error: err instanceof TypeError ? err.message : String(err) });
      }
      break;
    }

    case "zl:wispPrimary": {
      /* LobsterBrowse Settings: the active WISP server carries all
         traffic. "" restores the build-time endpoint. Persisted with
         the route shape so a restarted worker keeps the choice. */
      if (typeof msg.url === "string" && setPrimaryWisp(msg.url)) {
        void persistRoute(currentPrefix());
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "primary wisp needs a ws(s):// url or an empty string" });
      }
      break;
    }
    case "zl:wispRegister": {
      /* #168: the embedder announces the PUBLIC wisp endpoint for
         policy route "wisp" hosts (LB serves it as /build sjWisp;
         its own /wisp/ keeps password auth). Host-only by the #41
         gate; an empty string withdraws the endpoint. */
      if (typeof msg.url === "string" && (msg.url === "" || msg.url.startsWith("ws://") || msg.url.startsWith("wss://"))) {
        altRegister(msg.url);
        /* 2026-10-15: persist with the route shape so an idle-killed
           worker instance restores the endpoint without waiting for a
           re-announce that never comes (controllerchange does not
           fire on an instance restart). */
        void persistRoute(currentPrefix());
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "wisp registration needs a ws(s):// url or an empty string" });
      }
      break;
    }
    case "zl:wispAuth": {
      /* #496: host-only credential seam. The #41 gate keeps this type
         out of PAGE_MESSAGES, so no proxied page can set credentials.
         Memory-only: a worker restart drops the state and the host
         re-pushes. The reply never echoes the secret. */
      const w = msg.wispAuth;
      if (!w || w.op === "clear") {
        clearWispAuth();
        reply({ ok: true, wispAuth: wispAuthStatus() });
        break;
      }
      if (w.op !== "set") {
        reply({ ok: false, error: "zl:wispAuth requires op set or clear" });
        break;
      }
      const res = configureWispAuth(
        w.endpoint ?? primaryWispUrl(),
        w.username ?? "",
        w.password ?? "",
      );
      reply({ ok: res.ok, error: res.error, wispAuth: wispAuthStatus() });
      break;
    }
    case "zl:ping":
      /* Issue #17: echo the live route shape so embedders can detect a
         revert to defaults (worker restart, storage wipe) and re-push
         their config. */
      reply({
        ok: true,
        version: ZEOLITE_VERSION,
        degraded: getEngineDegraded(),
        prefix: currentPrefix(),
        /* Fixed shape since #32 (mirror removed); kept in the reply so
           old embedder probes that compare it stay compatible. */
        scheme: "b64u",
        httpsUpgrade: isHttpsUpgrade(),
        /* Lazy images: parity with the zl:config ack, so an embedder
           (the LB debug readout) reads the live choice from ping. */
        imageLazy: isImageLazy(), adaptiveTransit: adaptiveTransitEnabled(),
        /* #456 gate 4: the live auto-targeting choice, same
           embedder-visibility rule as the other toggles. */
        locationTargeting: locationTargetingEnabled(),
        /* #63: the live ?url= refusal choice, so an embedder detects a
           revert to defaults and re-pushes its config. */
        navHandles: navHandlesEnabled(),
        /* Injector phase 2: the live query-shape opt-in. */
        queryRoutes: queryRoutesEnabled(),
        /* Debugger wave slice 3: the live body-capture choice, so a
           host detects a revert to defaults and re-pushes its
           config. */
        bodyCapture: bodyCaptureEnabled(),
        /* #609: the live strict-opacity choice plus the custody the
           worker can actually mint with, so an embedder tells a
           policy refusal from a compat-mode downgrade apart. */
        strictOpacity: strictOpacityEnabled(),
        custody: routeCodec(),
        experimental: experimentalSnapshot(),
        profile: jarProfileState((e.source as { id?: string } | null)?.id),
        wispAuth: wispAuthStatus(),
        /* #544: a compact, factual capability report so a host or page
           can tell "unavailable by design" from "broken". It names
           what IS, never what could be: websocket is the transport a
           page socket would ride right now (the relay arm when an
           embedder channel is registered, the native wisp bridge
           otherwise); websocketPlaintext is the unconditional #525
           pass-through (no scheme upgrade exists anymore); webrtc is
           constant "unavailable" (RTCPeerConnection is deleted by the
           navguard, no silent fallback exists); replaySpool echoes the
           live zl:config authorization for over-cap upload replay. */
        capabilities: {
          websocket: relayAvailable() ? "relay" : "native-bridge",
          websocketPlaintext: true,
          webrtc: "unavailable",
          replaySpool: spoolUploadsEnabled(),
        },
      });
      break;
    case "zl:config": {
      // Rotate the URL shape at runtime.
      /* Issue #32: the mirror scheme is gone (it placed the real
         destination inside every browser-visible route string);
         a non-default scheme is rejected so an embedder learns
         immediately instead of silently degrading. */
      if (typeof msg.scheme === "string" && msg.scheme !== "b64u") {
        reply({ ok: false, error: "scheme removed: routes are b64u only (#32)" });
        break;
      }
      /* Control-plane torture fix: the prefix was applied unvalidated.
         "" and "/" collapse isEnginePath onto every same-origin path
         (the host locks itself out of the control plane, zl:doctor
         included, and the poisoned shape persists across restarts);
         reserved roots collide with navguard/NAVH/extension routing.
         Refuse atomically - no other knob moves on a bad prefix. */
      /* #633: an absent prefix keeps the live scheme, so only a
         provided value is validated (and refused atomically); a
         present non-string is refused too (the torture rows). */
      if (msg.prefix !== undefined && !validSchemePrefix(msg.prefix)) {
        reply({
          ok: false,
          error:
            'bad prefix: expected "/<segment>/" (letters, digits, _ or -, up to 32 chars, no engine-reserved root)',
        });
        break;
      }
      /* Validate all experimental selections atomically before changing
         existing settings. Selections never activate unfinished code. */
      if (msg.experimental !== undefined) {
        const accepted = selectExperimental(msg.experimental);
        if (!accepted.ok) {
          reply({ ok: false, error: accepted.error });
          break;
        }
      }
      /* #53: absent leaves the persisted choice (old embedders). */
      if (typeof msg.httpsUpgrade === "boolean") setHttpsUpgrade(msg.httpsUpgrade);
      /* #556: same rule for the replay-spool authorization. */
      if (typeof msg.spoolUploads === "boolean") setSpoolUploads(msg.spoolUploads);
      if (typeof msg.replayCapMb === "number") setReplayCapMb(msg.replayCapMb);
      /* Lazy images: same rule - absent keeps the live choice. */
      if (typeof msg.imageLazy === "boolean") setImageLazy(msg.imageLazy);
      /* #487 phase 4: learned demotion is opt-in; the ack echoes it. */
      if (typeof msg.adaptiveTransit === "boolean") setAdaptiveTransit(msg.adaptiveTransit);
      /* #456 gate 4: automatic targeting kill switch; the ack
         echoes the live value. */
      if (typeof msg.locationTargeting === "boolean") setLocationTargeting(msg.locationTargeting);
      /* #63: same migration-window rule for the ?url= refusal. */
      if (typeof msg.navHandles === "boolean") setNavHandles(msg.navHandles);
      /* Injector phase 2: same rule for the query-shape routes. */
      if (typeof msg.queryRoutes === "boolean") setQueryRoutes(msg.queryRoutes);
      /* COI parity: same rule for the credentialless stamp arm. */
      if (typeof msg.coi === "boolean") setCoi(msg.coi);
      if (typeof msg.bodyCapture === "boolean") setBodyCapture(msg.bodyCapture);
      /* #609: same rule for the strict-opacity custody policy. */
      if (typeof msg.strictOpacity === "boolean") setStrictOpacity(msg.strictOpacity);
      /* #633: absent keeps the live scheme, the rule every other
         knob follows. The old unconditional "/j/" default let a
         prefix-less toggle push reset the shape and persist the
         reset, so an idle-killed worker restored /j/ under pages
         still holding routes minted with the deployment prefix -
         the orphaned-route ERR_FAILED storm class. */
      if (typeof msg.prefix === "string") setScheme(msg.prefix);
      /* Issue #17: persist so a worker restart keeps the shape. */
      void persistRoute(currentPrefix());
      reply({ ok: true, prefix: currentPrefix(), scheme: "b64u", httpsUpgrade: isHttpsUpgrade(), imageLazy: isImageLazy(), adaptiveTransit: adaptiveTransitEnabled(), locationTargeting: locationTargetingEnabled(), navHandles: navHandlesEnabled(), queryRoutes: queryRoutesEnabled(), strictOpacity: strictOpacityEnabled(), spoolUploads: spoolUploadsEnabled(), replayCapMb: replayCapMbValue(), experimental: experimentalSnapshot() });
      break;
    }
    case "zl:reloadBypass":
      /* #211 (LobsterBrowse): arm the one-shot page-cache bypass for
         the next document GET (Reload and bypass cache). */
      setReloadBypass(true);
      reply({ ok: true });
      break;
    case "zl:mint": {
      /* #55/#54: mint an opaque route for a destination. The reply
         carries the route only, never the key: the key must not
         leave the worker realm. #54 residual 1 admits proxied
         pages to this case: a page can already construct a legacy
         route for any destination (the codec is page-public), so
         minting grants no new capability; mints are bounded to
         absolute http(s) destinations (mintableDest). With no key
         active (storage unavailable) this still answers, with a
         legacy route: the degraded mode, not an error. */
      if (typeof msg.dest !== "string" || !mintableDest(msg.dest)) {
        reply({ ok: false, error: "mint needs an absolute http(s) dest" });
        break;
      }
      /* The browser strips fragments before fetch interception, but
         the mint message still carries them. Source identity comes
         only from the browser-owned client/context, never msg.origin. */
      const sourceId = e.source && "id" in e.source ? e.source.id : undefined;
      const home = contextOf(VCTX, sourceId)?.targetOrigin ?? senderOrigin(e) ?? undefined;
      const dest = virtualHcaptchaFrameFragment(msg.dest, self.location.origin, home);
      /* Fragments belong to the browser, never the encoded network
         target. Otherwise the worker strips the decoded fragment
         before fetch and the document can never observe it. */
      const hash = dest.indexOf("#");
      let body = hash < 0 ? dest : dest.slice(0, hash);
      const tail = hash < 0 ? "" : dest.slice(hash);
      /* #751: a mint whose destination is itself a runtime
         origin-join of the engine's own absolute route URL (page JS
         read a rewritten URL literal - Discord's API_ENDPOINT - and
         joined it with its virtual origin, or fetched the absolute
         route through a foreign origin) mints for the RECOVERED
         destination: minting the garbage glue verbatim hands the
         page a route to a guaranteed upstream 404. MAC-verified
         through recoverJoinedPath; a null decode keeps the caller's
         own destination. The query rides on the minted URL, so the
         recovered destination keeps the parsed search. */
      try {
        const ju = new URL(body);
        const jrec = recoverJoinedPath(ju.pathname);
        if (jrec !== null) body = jrec + ju.search;
      } catch {
        /* mintableDest gated parseability; an unreachable parse keeps the dest */
      }
      /* #609: strict opaque custody. With strictOpacity on, a
         keyless worker refuses the mint with a named reason
         instead of answering a browser-decodable legacy route: the
         old silent downgrade was invisible to the caller and
         handed out a route that exposes the destination. The mint
         seam keeps its #54 page admission - the refusal applies to
         every sender, host and proxied page alike. */
      if (strictOpacityEnabled() && routeCodec() === "legacy") {
        reply({
          ok: false,
          error: "mint refused: strict opacity is on and no route key is active (storage degraded); a legacy route would expose the destination",
        });
        break;
      }
      /* Injector phase 2 (#511 absolute-write seam): a nav-bound
         mint (the navguard location/href writes) with queryRoutes
         on takes the query-shape handle (<real path>?<real query>&
         zlNavh=<token>) so an absolute location write commits the
         real pathname natively - pathname-routed SPAs (Blooket's
         /:gameId/play/:playerId) read location.pathname without any
         shim and would otherwise see the opaque /zl/<keyed> scheme
         route and fall into their catch-all ("Game not found.").
         Re-emission mints (fetch/beacon/XHR inputs) stay path-
         formed: a query handle would print the real path and query
         into the very records that seam exists to keep clean. A
         mint-refused collision (an engine-internal path) or a
         missing route key falls back to the path-form route; an
         expired handle re-mints at the serve seam (request.ts), so
         long-lived anchors stay usable. */
      /* #708 run 21: propagate the browsing-surface vouch through
         the page mint chain. A requester whose own context is a
         vouched browsing surface (the pane re-driving itself)
         binds itself as the token root, so the committed URL keeps
         a vouch carrier across in-pane navigations and worker
         restarts (the rehydrate reads the root; a dead
         continuation root resolves definite null and vouches).
         Anything else - a widget realm, an unclassed client, a
         fresh worker with no context yet - binds nothing: rootless
         tokens can never vouch (fail closed), so the CheckConnection
         widget's own mint stays rootless. */
      const mintRoot =
        msg.nav === true && contextOf(VCTX, sourceId)?.browsingSurface === true
          ? sourceId
          : undefined;
      /* Stored-handle transport: a nav-bound mint returns the navset route, so
         the page's location write lands on /zlsw/navset and the SW 302s
         to the clean tail + nav-store record (no token in the committed
         URL). */
      const ns = msg.nav === true && queryRoutesEnabled()
        ? buildNavSetUrl(msg.dest, undefined, mintRoot)
        : null;
      /* the navset tail carries the fragment inside u; the 302 the SW
         answers re-joins it, so the route needs no separate hash */
      const route = ns !== null ? ns.url : encodeDest(body) + tail;
      /* #609: the reply names the codec the route was minted with,
         so a caller tells an opaque keyed route from a compat-mode
         legacy one without probing the shape. */
      reply({ ok: true, route, codec: routeCodec() });
      break;
    }
    case "zl:decodeRoutes": {
      /* #180 (Injector phase 1): the anchor read shim's decode
         oracle. Keyed route tokens are undecodable in the page
         realm (the key never leaves the worker), so a read of a
         rewriter-minted anchor asks the worker to decode routes the
         page's own markup already carries; Startpage-style pages
         derive their visible breadcrumb from the anchor href, so
         without this the opaque route URL leaked onto the page
         surface. Admitted to proxied pages like zl:mint (the
         destinations are the page's own markup data); bounded per
         message (DECODE_ROUTES_MAX routes, 2048 chars each) so it
         cannot become a bulk oracle; garbage and foreign tokens
         decode to null and the caller keeps its native value. */
      const routes = Array.isArray(msg.routes) ? msg.routes.slice(0, DECODE_ROUTES_MAX) : [];
      const dests = routes.map((v: unknown): string | null => {
        if (typeof v !== "string" || v.length > 2048) return null;
        try {
          return decodeClientUrl(new URL(v, self.location.origin));
        } catch {
          return null;
        }
      });
      try { reply({ ok: true, dests }); }
      finally { port?.close(); }
      break;
    }
    case "zl:navHandle": {
      /* #63 (#54 design D): mint the opaque initial-navigation
         handle. Host-only by the #41 gate: zl:navHandle is not in
         PAGE_MESSAGES, so a proxied-page sender is refused above
         before this case ever runs - a page must not be able to mint
         initial-navigation handles for arbitrary destinations. The
         handle is a keyed token with a short TTL, stateless by
         construction: nothing is persisted, so it survives a SW
         restart (decode walks the route-key history the same way
         routes do). Without a route key (storage unavailable) this
         refuses instead of answering a legacy-shape handle, which
         would carry the destination decodably - exactly the leak
         the handle exists to stop. */
      if (typeof msg.dest !== "string" || !mintableDest(msg.dest)) {
        reply({ ok: false, error: "navHandle needs an absolute http(s) dest" });
        break;
      }
      /* #144: the handle URL is NAVH + "/" + <origin-only token> +
         <real path> + <real query>. The path is visible by design so
         pathname-routed SPAs can route; the host stays opaque to the
         browser, history and extensions (decision recorded in
         docs/security.md). */
      /* Injector phase 2: with queryRoutes on, the committed handle
         rides the query string (<real path>?<real query>&zlNavh=
         <token>), so location.pathname reads the real path natively -
         the LegacyUnforgeable class no shim can fix. Stored-handle
         transport (#714 run-25 conviction): the shell navigates to the navset
         mint route instead; the SW answers one 302 to the CLEAN tail
         and records the handle in its nav store, so the committed URL carries
         no token and the page realm (and same-origin child realms like
         /_/bscframe reading parent.location.href) never see it. A
         mint-refused collision (an engine-internal path) falls back
         to the NAVH form so the host keeps a usable handle. */
      const ns = queryRoutesEnabled()
        ? buildNavSetUrl(msg.dest, undefined, sourceClientId)
        : null;
      const url = ns ? ns.url : buildNavHandleUrl(msg.dest, undefined, sourceClientId);
      if (url === null) {
        reply({ ok: false, error: "navHandle unavailable: no route key (storage degraded); keep the legacy ?url= embed" });
        break;
      }
      registerJarNavHandle(ns ? NAVH + "/" + ns.token : url, sourceClientId);
      /* #609: the handle is keyed by construction (the refusal
         above covers the keyless case); the codec field says so. */
      reply({ ok: true, url, codec: "keyed" });
      break;
    }
    case "zl:adblock":
      /* Host toggle for the local rules and Ghostery network matcher.
         Decisions become no-ops while disabled. Resets to enabled on
         SW restart. */
      setRulesEnabled(msg.enabled !== false);
      reply({ ok: true });
      break;
    case "zl:rules":
      /* Host-app per-site rules (the rules chip / per-site settings):
         a host-scoped adblock override plus UA strings, evaluated per
         request against the target host (rules.ts). Ephemeral like
         zl:adblock: resets on SW restart, the host re-sends on boot. */
      /* #377: a UA change alters what upstream sends; drop the cache. */
      if (msg.ua !== lastRulesUa) {
        lastRulesUa = msg.ua;
        void pageCacheClear();
      }
      reply({ ok: true, count: setSiteOverrides(msg.rules, msg.ua) });
      break;
    case "zl:jarProfile":
      /* Host-app jar identity (incognito): switch the whole cookie
         jar between the durable default profile and a throwaway
         session profile. Session cookies never touch IndexedDB and
         are dropped on the switch back (cookies.ts). Resets to
         default on SW restart; the host re-sends on boot, on the
         incognito toggle, and on controllerchange. */
      reply(setJarProfile(msg.profile, (e.source as { id?: string } | null)?.id));
      /* #179: the page cache spans jar profiles; a profile switch
         drops it so one profile's cached pages never surface for
         another. */
      void pageCacheClear();
      break;
    case "zl:getJars":
      /* #41: jar enumeration for the host (the host settings UI
         renders and manages cookie-jar state). Host-only: the
         proxied-sender gate above refuses target-site pages. */
      /* #267: the enumeration and the active flag are the requesting
         client's own, not the legacy global. */
      const jarViews = jarEnumeration((e.source as { id?: string } | null)?.id);
      reply({ ok: true, active: jarViews.find((p) => p.active)?.profile ?? jarProfileState(), profiles: jarViews });
      break;
    case "zl:clearJar": {
      /* #41: clear the active (or named) jar profile, or one origin
         inside it. Refuses malformed input instead of coercing. */
      const r = jarClearScope(msg.profile, msg.origin, (e.source as { id?: string } | null)?.id);
      /* #179: a cleared jar means the cached pages may be another
         session's; drop the page cache with it. */
      if (r.ok) void pageCacheClear();
      e.waitUntil(
        (async () => {
          /* #254: durable before the ack, so a worker death between
             the clear and the write cannot resurrect the cookies. */
          await flushJarPersist();
          reply(r.ok ? { ok: true, jars: r.jars, cookies: r.cookies } : { ok: false, error: r.error });
        })(),
      );
      break;
    }
        case "zl:transport": {
      /* #64: host-side engine selection (the DevTools toggle).
         No engine = a poll (devtools keeps its select in
         sync, the same pattern as the tracing toggle); an
         invalid engine refuses honestly; a valid one
         switches the transport for the NEXT init(): the
         running client keeps its engine until the service
         worker restarts, and the switchEngine seam forces the
         re-init on the next request. #390: the choice persists in
         the Cache API and survives an idle worker restart
         (controllerchange never fires for one, so the embedder
         cannot re-send it); tracing stays ephemeral. */
      const eng = (msg as { engine?: unknown }).engine;
      if (eng === undefined) {
        await engineReady(); // #390: answer the restored choice, not the pre-restore default
        reply({ ok: true, engine: currentEngine() });
      } else if (eng !== "libcurl" && eng !== "epoxy") {
        reply({ ok: false, error: "transport needs engine libcurl|epoxy" });
      } else {
        wispTransport.switchEngine(eng);
        reply({ ok: true, engine: currentEngine() });
      }
      break;
    }
case "zl:loadState": {
  /* Host-only loading-indicator query: how many upstream requests
     for a destination host (absent host = the global sum) are
     still in flight, plus the rewrite streams currently pumping.
     TTFB semantics: a request counts until its headers arrive or
     it fails; document bodies rewriting past TTFB are the
     streams number. Refused for proxied-page senders by the gate
     above: the counts must not enumerate other sites. */
  const host = typeof (msg as { host?: unknown }).host === "string" ? (msg as { host?: string }).host : undefined;
  reply({ ok: true, inflight: loadInflight(host || undefined), streams: activeStreams(host || undefined) });
  break;
}
case "zl:tracing":
      /* 1.2 Halide: opt-in rewrite tracing ring. Off by default;
         resets to off on SW restart, so the host re-sends it. */
      setTracing(msg.enabled !== false);
      reply({ ok: true, enabled: msg.enabled !== false });
      break;
    case "zl:getTracing": {
      /* Delta poll, same cursor protocol as zl:getNetLog, generation
         included so a devtools that reconnected across a worker
         restart resets its tracing cursor like the netLog one. */
      const since = (msg as { since?: number }).since ?? 0;
      reply({ ok: true, generation: netLogGeneration(), ...tracingSnapshot(since) });
      break;
    }
    case "zl:siteRoute":
      if (!msg.site) {
        reply({ ok: false, error: "missing site" });
        break;
      }
      setSiteEnabled(msg.site, msg.enabled !== false);
      reply({ ok: true });
      break;
    case "zl:wsOpen": {
      /* 1.3 Carbide: the port IS the connection: events flow back on
         it, send/close flow forward on it. */
      if (
        !port ||
        typeof msg.url !== "string" ||
        !/^wss?:/i.test(msg.url) ||
        !wsProtocolsValid(msg.protocols)
      ) {
        wsPreBridgeFail(port, typeof msg.url === "string" ? msg.url : "", "bad zl:wsOpen");
        break;
      }
      /* #511: a registered relay channel carries page WebSockets on
         the embedder's guarded egress (the same path as relayed
         fetches); the wisp arm below stays for embedders without a
         relay, so its transport wait only runs then. No
         cross-fallback: a relay ws failure is an honest page error,
         never a silently wedged second transport (ponytail: a
         fallback would double-open the socket). */
      const viaRelay = relayAvailable();
      if (!viaRelay) {
        /* Issue #4: an all-cached page can open a WebSocket before any
           proxied fetch initialized the transport; openWebSocket would
           throw on the uninitialized client and every bridge ws closed
           1006. Wait for the transport here (sends queue at the bridge
           until the handshake completes). */
        try {
          await wispTransport.ready();
        } catch {
          wsPreBridgeFail(port, msg.url, "transport unavailable");
          break;
        }
      }
      /* Deep-integration item 4: per-origin virtual WS identities. The
         handshake carries the initiator's virtual origin, the jar's
         cookies for the target and the per-site UA (an active
         fingerprint profile still wins), instead of the single
         bridge identity every proxied site used to share. The origin
         is an explicit message field when the sender knows it, else
         recovered from the controlling client's route - the same
         initiator recovery the fetch path uses (works for
         worker-relayed sockets too, since the relay runs in the page
         context). Headers are engine-built only: a page can never
         smuggle handshake headers onto the transport. */
      /* Bug-scout fix: msg.origin was a spoof vector (any proxied
         page could forge the per-origin handshake identity). The
         sender's own client route is the only source; worker-relayed
         sockets resolve to their page the same way. Unknown sender
         means no Origin header, honest absence. */
      let wsOrigin: string | null = senderOrigin(e);
      /* Issue #32: the page shim no longer retargets same-origin ws
         URLs (it never sees the real origin). An engine-origin ws URL
         carries no destination: the sender's own virtual context
         (#33) supplies the target; the sender's client route decodes
         as the restart fallback; an unknown sender fails closed.
         Cross-origin URLs pass through: the page named that host
         itself. Worker-relayed sockets arrive via their page's relay,
         so they resolve against the page context, same as before. */
      let wsUrl = msg.url;
      try {
        const u = new URL(msg.url);
        /* #755: the scheme-glued twin at the ws seam - page JS wrote
           "wss://" + location.origin + <rewritten route path>, which
           parses as host "wss"/"ws"/"https" with pathname
           "//<engine authority>/<route>/<tail>". Recover the embedded
           engine route (MAC-verified, same trust as the fetch seam)
           and keep the page's ws scheme on the recovered host; a null
           decode keeps the ordinary resolution below. */
        if (u.host !== self.location.host && /^(wss?|https?)$/.test(u.host.toLowerCase()) && u.pathname.startsWith("//")) {
          const glued = recoverSchemeGlued(new URL(u.host.toLowerCase().replace(/^wss?$/, "https") + ":" + u.pathname + u.search));
          if (glued !== null) {
            const g = new URL(glued);
            g.protocol = u.protocol;
            wsUrl = g.href;
          }
        }
        /* #279: engine-local ws URLs arrive with the ws/wss scheme
           and u.origin carries it, so it can never equal the
           worker https origin - the engine-local test is host
           equality. */
        if (u.host === self.location.host) {
          const srcId = (e.source as { id?: string } | null)?.id;
          let home = contextOf(VCTX, srcId)?.targetOrigin ?? null;
          /* #755: a clean-URL pane after a worker restart carries no
             decodable client URL, so the context map is empty for it
             and the old code failed closed to "unknown ws context" -
             silently killing the socket (the QR spin) with no DIAG
             row. Rehydrate from the browser-committed client URL and
             the nav-store record first, the same recovery the fetch
             escape seam runs. */
          if (!home && srcId) home = (await rehydrateClientContext(srcId))?.targetOrigin ?? null;
          if (!home) {
            const client = e.source;
            const cu = client && "url" in client ? decodeClientUrl(new URL((client as { url: string }).url, self.location.origin)) : null;
            home = cu ? new URL(cu).origin : null;
          }
          if (!home) {
            wsPreBridgeFail(port, msg.url, "unknown ws context");
            break;
          }
          /* #279: a handle (NAVH) ws route carries the real path
             visibly and a routed ws literal decodes to its true
             destination, so the full client decode resolves the
             path exactly; everything else keeps the origin-level
             retarget (root-relative paths, opaque legacy tails). */
          const full = decodeClientUrl(u);
          const t = new URL(full ?? u.pathname + u.search, home);
          t.protocol = u.protocol;
          wsUrl = t.href;
        }
      } catch {
        /* unparseable URL: the wss?: validation already answered */
      }
      const wsHeaders = wsIdentityHeaders(wsOrigin, wsUrl, {
        profile: getFpProfile(),
        clientId: sourceClientId,
      });
      (viaRelay ? wsRelayBridge : wsBridge).open(port as unknown as PortLike, wsUrl, Array.isArray(msg.protocols) ? msg.protocols : [], wsHeaders);
      break;
    }
    case "zl:cosmeticTokens": {
      /* #551 second slice: the page cosmetic runtime asks for its
         document's dynamic hide stylesheet with the DOM tokens it
         collected. The handler derives the document URL from the
         sender's own client route, re-applies every cosmetic gate,
         bounds the token arrays and the per-client query budget,
         and replies on the transferred port (one bounded DIAG row
         per client at the done report or the first refusal). */
      e.waitUntil(handleCosmeticTokens(e));
      break;
    }
    case "zl:docCookie": {
      /* 1.6 Hydride: single-channel document.cookie sync. The port
         is transferred once and kept; the initial message and every
         follow-up on the port is answered with the authoritative jar
         view, so the page-side cache stays eventually consistent
         without a fresh MessageChannel per read/write. */
      /* Bug-scout fix: msg.origin was a spoof vector; any proxied
         page could read or write another site's jar cookies by
         claiming its origin. The sender's own client route decides
         the jar; the claim is never read. */
      /* #714 B2: a bare clean-path commit (the /_/bscframe sentinel
         class) never decodes as a client URL, so senderOrigin fails
         closed and the sentinel realm's document.cookie stayed empty
         while a real same-origin frame shares the page jar. Fall
         back to the serve-time realm-origin record - the same
         worker-recovered truth the zl:getVirtualOrigin lane uses,
         never a page-supplied claim; unrecorded senders still fail
         closed. */
      const origin = senderOrigin(e) ?? realmOriginFor((e.source as { id?: string } | null)?.id);
      if (!port || !origin) {
        reply({ ok: false, error: "bad zl:docCookie" });
        break;
      }
      /* #534: the same port also carries cookieStore facade ops
         ({ cs, rid }); the reply echoes rid and adds the structured
         record view. The document.cookie shim ignores both extras. */
      type CsMsg = { op?: unknown; init?: unknown; rid?: unknown };
      const handle = (set?: unknown, cs?: CsMsg) => {
        /* #267: the port's own client scopes the jar view. */
        const cid = (e.source as { id?: string } | null)?.id;
        if (typeof set === "string") documentCookieWrite(origin, set, cid);
        let items: FacadeCookie[] | undefined;
        let facadeError: string | undefined;
        if (cs && typeof cs === "object" && typeof cs.rid === "number") {
          const init = cs.init && typeof cs.init === "object" ? (cs.init as Record<string, unknown>) : undefined;
          /* #599: facade validation rejects with TypeError. The reply
             carries the error so the page promise rejects - a silent
             no-op is never an outcome. */
          try {
            items = cookieStoreOp(typeof cs.op === "string" ? cs.op : undefined, init, origin, cid).items;
          } catch (err) {
            facadeError = err instanceof Error ? err.message : String(err);
          }
        }
        if (facadeError !== undefined) port.postMessage({ ok: false, error: facadeError, rid: cs?.rid });
        else port.postMessage({ ok: true, cookie: documentCookieRead(origin, cid), items, rid: cs?.rid });
      };
      handle(msg.set, (msg as { cs?: CsMsg }).cs);
      port.onmessage = (ev: MessageEvent) => {
        const d = ev.data as { set?: unknown; cs?: CsMsg };
        handle(d.set, d.cs);
      };
      /* #35: keep the port so the fetch path can push jar updates
         (Set-Cookie on a proxied response) into this client's
         optimistic document.cookie copy. Same origin-trust rule as the
         reads above: the jar was fixed by senderOrigin, the page can
         claim nothing. */
      const cid = (e.source as { id?: string } | null)?.id;
      if (cid) registerDocCookiePort(cid, port, origin);
      break;
    }
    case "zl:navRecord": {
      /* Stored-handle transport (#731): a proxied page's pushState/
         replaceState commits the CLEAN path and reports the new
         committed URL; the SW records the handle for the sender's own
         client + path so a later reload or deep link of it resolves.
         The origin is recovered worker-side from the sender's context
         (never read from the message), the path must be a same-origin
         non-route path, and the token is freshly MAC-minted - a page
         can only ever record its own virtual home. */
      const origin = contextOf(VCTX, sourceClientId)?.targetOrigin ?? senderOrigin(e);
      const raw = typeof (msg as { url?: unknown }).url === "string" ? (msg as { url: string }).url : "";
      let u: URL | null = null;
      try { u = new URL(raw, self.location.origin); } catch { u = null; }
      if (
        origin && /^https?:$/.test(new URL(origin).protocol) && u && u.origin === self.location.origin &&
        u.pathname.startsWith("/") && !queryHandlePathShaped(u.pathname)
      ) {
        const token = encodeNavHandle(origin, NAVH_TTL_MS, sourceClientId ?? undefined);
        if (token && sourceClientId) {
          navPut(sourceClientId, u, {
            token,
            exp: Date.now() + NAVH_TTL_MS,
            root: sourceClientId,
            origin,
            at: Date.now(),
          });
        }
      }
      break;
    }
    case "zl:pageError": {
      /* A script error or unhandled rejection in a proxied page,
         reported by the bootstrap. The page is untrusted: the event is
         attributed to the sender's OWN client only, every field is
         type-checked and clipped, the per-document budget bounds the
         flood, and the cause stays "unknown" (the engine cannot tell a
         rewrite-induced break from the site's own bug). */
      if (!sourceClientId || !allowPageError(sourceClientId)) break;
      const pe = msg as { k?: unknown; m?: unknown; at?: unknown; st?: unknown };
      const clip = (v: unknown, n: number): string | undefined => (typeof v === "string" && v ? v.slice(0, n) : undefined);
      DIAG.emit({
        clientId: sourceClientId,
        category: "RUNTIME",
        cause: "unknown",
        severity: "error",
        stage: "SCRIPT_EXECUTION",
        message: (pe.k === "rejection" ? "page unhandled rejection: " : "page script error: ") + (clip(pe.m, 300) ?? "no message") + " [page-reported]",
        technicalReason: clip(pe.at, 200),
        stack: clip(pe.st, 600),
      });
      break;
    }
    case "zl:shimError": {
      /* #825: a bootstrap shim threw during install; the page keeps
         running with the remaining shims and the failure is recorded,
         never silent. Page-untrusted sender, own client only, budgeted
         like page errors. */
      if (!sourceClientId || !allowPageError(sourceClientId)) break;
      const se = msg as { n?: unknown; m?: unknown };
      const n = typeof se.n === "string" ? se.n.slice(0, 64) : "?";
      const m = typeof se.m === "string" ? se.m.slice(0, 300) : "unknown";
      DIAG.emit({
        clientId: sourceClientId,
        category: "RUNTIME",
        cause: "failure",
        severity: "error",
        stage: "RUNTIME_INJECTION",
        message: "bootstrap shim install failed: " + n,
        technicalReason: m,
      });
      break;
    }
    case "zl:spa404": {
      /* #456 gate 4: the page-side own-404 watcher report (injected
         by the init script). The sender's own client route is the
         only origin source (a page claim is never read) and the
         report carries no data, so this grants no capability: a
         forged report can only corroborate the sender's OWN origin
         into the bounded, fail-open hybrid location pass.
         Corroboration lives in location-targeting.ts; no reply is
         needed (the watcher sends no port). */
      const origin = senderOrigin(e);
      if (origin) recordSpa404Report(origin, sourceClientId);
      break;
    }
    case "zl:dlIntent": {
      /* #541: the a[download] intent report (fire and forget like
         zl:spa404). The URL key is the raw engine URL the page
         computed - never a decoded or page-claimed upstream target -
         and the response seam matches it against the navigation's
         own request URL with a client binding, TTL and single use.
         A forged intent can only label the sender's own client;
         grants no capability, so no reply is sent. */
      const p = msg as { url?: unknown; filename?: unknown };
      const url = typeof p.url === "string" ? p.url.slice(0, 8192) : "";
      const filename = typeof p.filename === "string" ? p.filename.slice(0, 512) : "";
      if (url) DL.registerIntent(url, filename, sourceClientId ?? "");
      break;
    }
    case "zl:getVirtualOrigin": {
      /* #130: this client's own virtual origin, recovered from the
         sender's engine route (never a page-supplied claim). The page
         marks its window so recipient frames can label engine-delivered
         messages with the sender's virtual origin. Undecodable senders
         fail closed (null: no marker installed). #725: an adopted
         subframe realm (a bare-path src no codec decodes) falls back
         to the destination the #708 nav seam recorded for its
         client at serve time, still worker-recovered truth. */
      const src = e.source as { id?: string } | null;
      reply({ ok: true, vo: senderOrigin(e) ?? realmOriginFor(src?.id) });
      break;
    }
    case "zl:embedderOrigin": {
      /* #107 phase 2: the boot page reports the app origin embedding
         the engine. The stored value is only ever a postMessage
         targetOrigin, so a forged registration sends nothing to any
         window not already resident at the claimed origin. */
      const o = typeof msg.origin === "string" ? msg.origin : "";
      if (/^https:\/\/[^/]+$/.test(o)) {
        embedderOrigin = o;
        setEmbedderOrigin(o);
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "bad zl:embedderOrigin" });
      }
      break;
    }
    case "zl:getEmbedder": {
      /* #107 phase 2: an embedded proxied frame asks who embedded
         it. url is THIS client's own virtual URL decoded worker-side
         from its route (never a page claim); origin is the
         registered embedder or null (fail closed). Page-facing by
         design: the payload names only the sender's own state and
         the public embedder origin. */
      let url: string | null = null;
      const src = e.source as Client | null;
      if (src && src.url) {
        try {
          url = decodeClientUrl(new URL(src.url, self.location.origin));
        } catch {
          url = null;
        }
      }
      /* #739: #731 commits panes at clean URLs no codec route decodes,
         so decodeClientUrl returns null and the embedsync handshake
         fail-closed (no title, favicon or URL sync on any proxied
         page). Fall back to the serve-time per-client VirtualContext
         the navigate seam established: still worker-recovered truth,
         never a page claim. */
      if (url === null) {
        const ctx = contextOf(VCTX, src?.id);
        if (ctx) url = ctx.currentUrl;
      }
      /* #313: a worker replacement also wipes the serve-time context the
         #739 fallback reads, so a clean-URL pane's handshake failed
         closed after a swap and the shell could attribute none of its
         post-restart events. The nav store's client-scoped record is
         durable across worker evaluations and composes through the same
         MAC-verified decodeCommittedHandle the request path uses;
         fail-closed when no record exists or no held key verifies. */
      if (url === null && src?.id && src.url) {
        try {
          const cu = new URL(src.url, self.location.origin);
          const rec = await navGet(src.id, cu);
          const committed = rec ? decodeCommittedHandle(cu, rec.token) : null;
          if (committed) url = committed.destination;
        } catch {
          /* fail closed: url stays null */
        }
      }
      /* Fifteenth live escape (Xylene #299, 2026-12-05, live pin 276):
         answer from the durable, seeded truth (swstate) first. The
         /build split-shell seed and zl:learnEmbedder both register via
         setEmbedderOrigin there, but this module-local copy only moves
         on a direct zl:embedderOrigin post - so a fresh origin whose
         registration post was lost answered null forever and the root
         bounce page never folded back to the shell. */
      /* Sixteenth live escape (Xylene #299, 2026-12-05, live pin 277):
         a disarmed worker whose activate-time seed missed (a cold origin
         server outlasting it) answered null on every poll forever, so a
         bounce page parked at the content URL never folded. Re-run the
         bounded deployment-config seed on each read (single-flight, a
         no-op once armed): as soon as /build answers, the reply carries
         the shell origin and the parked page leaves for the app. */
      await ensureSplitConfigSeededDeep();
      reply({ ok: true, origin: getEmbedderOrigin() || embedderOrigin || null, url, clientId: src?.id ?? null });
      break;
    }
    case "zl:learnEmbedder": {
      /* 2026-12-04 tenth live escape (Xylene #299): the bounce page's
         zl:getEmbedder poll is a pure read of in-memory state, so a
         disarmed gate answers null forever. The parked page asks the
         worker to LEARN instead: run the bounded boot-page ask and
         register any cross-origin https reply durably (setEmbedderOrigin
         mirrors to the embedderstore), so a multi-tab session self-heals
         and the page's next poll leaves for the shell. Page-facing by
         design: the reply names only the public embedder origin. */
      const learned = await learnEmbedderFromBootPage();
      reply({ ok: !!learned, origin: learned || null });
      break;
    }
    case "zl:fingerprint":
      /* 1.8 Telluride: resolve + compile the profile, or drop back to
         fully native surfaces. */
      /* #377: the cache key is the URL alone, so a persona or UA change
         must drop what was stored under the old one. */
      {
        const fpKey = JSON.stringify(msg.profile ?? null);
        if (fpKey !== lastFingerprintKey) {
          lastFingerprintKey = fpKey;
          void pageCacheClear();
        }
        const r = setFingerprint(msg.profile ?? null);
        /* 2026-11-22 (#708 follow-up): an accepted profile also owns
           the epoxy transport's wire-default UA (header-less requests
           and the wisp WS handshake would otherwise leak epoxy's
           built-in X11 Linux identity under the spoofed browser);
           per-request site-rule UAs still win at the header seam. */
        if (r.ok) setEpoxyUserAgent(r.profile ? r.profile.userAgent : "");
        /* 2026-11-23 (epoxy identity lane): the same profile may pin
           the TLS voice explicitly (tlsVoice: "chromium" | "firefox"
           | "native"); absent or junk = UA-synced. Applied with the
           accepted profile, like the UA default above. */
        if (r.ok)
          setEpoxyIdentityVoice(
            epoxyIdentityVoiceOf((msg.profile as { tlsVoice?: unknown } | null | undefined)?.tlsVoice),
          );
        reply(r);
      }
      break;
    case "zl:recordStart": {
      /* 1.9 Fullerene: deterministic session recording. Forcing the
         tracing ring on is a recording side effect, not a silent
         surveillance default: recording is always explicit. */
      if (rec) {
        reply({ ok: false, error: "recording already active: " + rec.id });
        break;
      }
      const snap = tracingSnapshot(0);
      rec = beginRecording({
        id: msg.recId,
        now: Date.now(),
        netCursor: netLogCursor(),
        traceCursor: snap.lastSeq,
        tracingWasEnabled: snap.enabled,
      });
      setTracing(true);
      reply({ ok: true, record: { id: rec.id, startedAt: rec.startedAt } });
      break;
    }
    case "zl:recordStop": {
      if (!rec) {
        reply({ ok: false, error: "no recording active" });
        break;
      }
      const r = rec;
      rec = null;
      const record = finishRecording(r, {
        now: Date.now(),
        engine: ZEOLITE_VERSION,
        netEntries: netLogSince(r.netCursor),
        traceEntries: tracingSnapshot(r.traceCursor).entries,
        cookieJar: [...jarSnapshot()],
      });
      setTracing(r.tracingWasEnabled);
      reply({ ok: true, record });
      break;
    }
    case "zl:find": {
      /* #29: in-page find. The SW cannot touch page DOM, so the
         command is forwarded to the page whose client route decodes
         to msg.dest exactly (addressing is fully SW-side; the
         findLoad message itself carries no destination, #32); that
         page runs the compiled finder, whose
         source is attached to the message and evaluated once per
         document by the bootstrap loader. Replies flow back on the
         transferred port; a page that never answers - no proxied
         document at dest, or one without the bootstrap - fails
         honestly on the timeout instead of hanging the find bar. */
      if (
        !port ||
        typeof msg.dest !== "string" ||
        (msg.cmd !== "find" && msg.cmd !== "next" && msg.cmd !== "prev" && msg.cmd !== "clear") ||
        (msg.cmd === "find" && typeof msg.pattern !== "string")
      ) {
        reply({ ok: false, error: "bad zl:find" });
        break;
      }
      e.waitUntil(
        (async () => {
          const code = await loadFinderSource();
          if (code === null) {
            reply({ ok: false, error: "finder bundle unavailable" });
            return;
          }
          const mc = new MessageChannel();
          let done = false;
          let timer: ReturnType<typeof setTimeout>;
          const finish = (payload: {
            ok: boolean;
            error?: string;
            matches?: number;
            ordinal?: number;
            highlight?: string;
          }) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reply(payload);
            mc.port1.close();
          };
          timer = setTimeout(() => finish({ ok: false, error: "find: page did not answer" }), 10000);
          mc.port1.onmessage = (ev) => {
            const d = ev.data as {
              ok?: boolean;
              error?: string;
              matches?: number;
              ordinal?: number;
              highlight?: string;
            };
            finish(
              d && typeof d.ok === "boolean"
                ? { ok: d.ok, error: d.error, matches: d.matches, ordinal: d.ordinal, highlight: d.highlight }
                : { ok: false, error: "bad find reply" },
            );
          };
          const cs = await self.clients.matchAll({ type: "window" });
          let target: Client | null = null;
          for (const c of cs) {
            try {
              const cu = new URL(c.url, self.location.origin);
              if (decodeClientUrl(cu) === msg.dest) {
                target = c;
                break;
              }
            } catch { /* not a routable client URL: skip */ }
          }
          if (!target) {
            finish({ ok: false, error: "find: no proxied page at dest" });
            return;
          }
          target.postMessage(
            { type: "zl:findLoad", cmd: msg.cmd, pattern: msg.pattern, options: msg.options, code },
            [mc.port2],
          );
        })(),
      );
      break;
    }
    case "zl:downloads":
      /* 1.7 Sulfide: registry snapshot, newest first. */
      reply({ ok: true, downloads: DL.snapshot() });
      break;
    case "zl:cancelDownload": {
      const id = msg.id;
      if (typeof id !== "string") {
        reply({ ok: false, error: "missing id" });
        break;
      }
      reply({ ok: DL.cancel(id) });
      break;
    }
    case "zl:pauseDownload": {
      const id = msg.id;
      if (typeof id !== "string") {
        reply({ ok: false, error: "missing id" });
        break;
      }
      /* #118: pause severs like cancel but keeps the entry resumable. */
      reply({ ok: DL.pause(id) });
      break;
    }
    case "zl:resumeDownload": {
      const id = msg.id;
      if (typeof id !== "string") {
        reply({ ok: false, error: "missing id" });
        break;
      }
      /* #118: async - the Range request goes through the wisp tunnel. */
      e.waitUntil(
        DL.resume(id).then(
          (r) => reply({ ok: r.ok, error: r.error }),
          (err) => reply({ ok: false, error: String(err) }),
        ),
      );
      break;
    }
    case "zl:saveDownload": {
      const id = msg.id;
      if (typeof id !== "string") {
        reply({ ok: false, error: "missing id" });
        break;
      }
      /* #118: the UI host owns the save; the blob crosses the
         MessageChannel by structured clone. */
      e.waitUntil(
        DL.assemble(id).then(
          (a) =>
            reply(
              a
                ? { ok: true, blob: a.blob, filename: a.filename, mime: a.mime }
                : { ok: false, error: "no buffered artifact for this entry" },
            ),
          (err) => reply({ ok: false, error: String(err) }),
        ),
      );
      break;
    }
    case "zl:exportSession": {
      /* 1.7 Sulfide: encrypted session export (cookies + tabs +
         caller extras). The passphrase only ever lives in this
         message; the blob carries ciphertext. */
      const pass = msg.passphrase;
      if (typeof pass !== "string" || pass.length < 8) {
        reply({ ok: false, error: "passphrase must be at least 8 characters" });
        break;
      }
      e.waitUntil(
        (async () => {
          try {
            reply({
              ok: true,
              blob: await encryptSession(pass, {
                version: ZEOLITE_VERSION,
                created: Date.now(),
                cookies: [...jarSnapshot((e.source as { id?: string } | null)?.id)],
                tabs: TABS.list(),
                extra: msg.extra ?? null,
              }),
            });
          } catch (err) {
            reply({ ok: false, error: String(err) });
          }
        })(),
      );
      break;
    }
    case "zl:importSession": {
      const pass = msg.passphrase;
      if (typeof pass !== "string" || msg.blob === null || typeof msg.blob !== "object") {
        reply({ ok: false, error: "missing passphrase or blob" });
        break;
      }
      e.waitUntil(
        (async () => {
          try {
            const data = (await decryptSession(pass, msg.blob)) as {
              cookies?: Array<[string, unknown[]]>;
              extra?: unknown;
            };
            if (!Array.isArray(data.cookies)) throw new Error("no cookies in session blob");
            /* 2.2 Arsenide: merge mode with a per-cookie conflict rule;
               replace stays the default so existing callers are
               unchanged. */
            const cid = (e.source as { id?: string } | null)?.id;
            if (msg.mode === "merge") {
              const rule: JarConflictRule =
                msg.rule === "import-wins" || msg.rule === "keep-newest" ? msg.rule : "keep-existing";
              const counts = jarMerge(data.cookies, rule, cid);
              /* #254: the imported session is durable before the ack. */
              await flushJarPersist();
              reply({ ok: true, extra: data.extra ?? null, merged: counts });
            } else {
              jarReplace(data.cookies, cid);
              /* #254: the imported session is durable before the ack. */
              await flushJarPersist();
              reply({ ok: true, extra: data.extra ?? null });
            }
          } catch (err) {
            reply({ ok: false, error: String(err) });
          }
        })(),
      );
      break;
    }
    case "zl:sameSite":
      /* 2.2 Arsenide: opt-in SameSite policy knob on the jar. Unknown
         values fall back to "off" and the reply reports the effective
         policy so the caller cannot believe a bogus knob landed. */
      reply({ ok: true, policy: setSameSitePolicy(msg.policy) });
      break;
    case "zl:teardown":
      e.waitUntil(
        (async () => {
          // Close every bridged WebSocket first: no dangling streams.
          wsBridge.closeAll();
          // 1.4 Boride: cookies do not survive an engine switch.
          jarClear();
          // #539: learned transit evidence does not survive teardown.
          adaptiveEvidenceReset();
          // #254: the empty jar is durable before the ack.
          await flushJarPersist();
          // Drop every cache this SW owns, then unregister. Existing
          // pages lose their controller on next navigation; the adapter
          // also reloads them.
          const names = await caches.keys();
          await Promise.all(names.map((n) => caches.delete(n)));
          reply({ ok: true });
          /* Control-plane torture fix: the reply already said ok:true,
             so an unregister rejection here used to escape the
             waitUntil promise as an unhandled rejection the browser
             logs after the event lifetime ended. It stays a bounded
             diagnostic instead: the caches are dropped, the jar is
             cleared and durable, and the operator sees why the
             registration survived. */
          try {
            await self.registration.unregister();
          } catch (err) {
            DIAG.emit({
              category: "SERVICE_WORKER",
              severity: "warning",
              cause: "failure",
              message: "teardown unregister failed",
              technicalReason: String(err).slice(0, 160),
            });
          }
        })(),
      );
      break;
    case "zl:getNetLog": {
      // Delta sync: the devtools page sends the last seq it has seen and
      // gets only newer entries, so polling stays cheap at any ring size.
      const since = (msg as { since?: number }).since ?? 0;
      const clientId = msg.clientId === undefined ? undefined : String(msg.clientId).slice(0, 256);
      const scoped = clientId === undefined ? null : netLogSince(0, clientId);
      reply({ entries: netLogSince(since, clientId), lastSeq: netLogCursor(), generation: netLogGeneration(), clientId: clientId ?? null,
          version: ZEOLITE_VERSION, stats: scoped === null ? { ...transitStats(), adaptive: adaptiveEvidenceSnapshot(), locationTarget: locationTargetSnapshot() } : {
            native: scoped.filter(x => x.transport === "NativeTransit").length,
            fallback: scoped.filter(x => x.transport === "RewriteFallback").length,
            fallbacks: scoped.filter(x => x.fallbackReason).map(x => ({ ts: x.ts, url: x.dest, reason: x.fallbackReason, traceId: x.traceId })),
          } });
      break;
    }
    case "zl:navLoopBypass": {
      /* #745 follow-up: a reload-loop interstitial asks for a one-shot
         bypass of its own destination. The page supplies only a string;
         the worker validates scheme and length here, so this grants no
         cross-site capability. */
      const dest = String((msg as { dest?: unknown }).dest ?? "").slice(0, 2048);
      if (!/^https?:\/\//i.test(dest)) {
        reply({ ok: false, error: "bad dest" });
        break;
      }
      armNavLoopBypass(dest);
      reply({ ok: true });
      break;
    }
    case "zl:getDiag": {

      /* UI -> SW: diagnostics delta poll. Same cursor protocol as
         zl:getNetLog so the devtools page can poll both cheaply. */
      const since = (msg as { since?: number }).since ?? 0;
      const clientId = msg.clientId === undefined ? undefined : String(msg.clientId).slice(0, 256);
      reply({ ok: true, generation: netLogGeneration(), clientId: clientId ?? null, /* #711 C0 piggyback: */ loopLag: loopLagStats(), ...DIAG.snapshot(since, clientId) });
      break;
    }
    case "zl:privacy": {
      /* #550 ship 2: the strict privacy toggle. Host-only by the #41
         gate (never in PAGE_MESSAGES): a proxied page must not read or
         flip the operator privacy mode. Memory-only, like every other
         privacy-relevant state: a worker restart clears it and the
         host page re-declares intent. */
      const strict = (msg as { strict?: unknown }).strict === true;
      setStrictPrivacy(strict);
      reply({ ok: true, strict });
      break;
    }
    case "zl:domInspect": {
      /* #550 Tier 2 DOM inspection, first slice. Host-only by the
         dispatch gate above (not in PAGE_MESSAGES): a proxied page
         must never open an inspection session, not even for itself.
         authorize/revoke manage the session; snapshot/styles/console
         relay one bounded request to the client's bootstrap bridge.
         Replies carry the page generation the session pinned - the
         engine discards stale generations, the devtools page also
         discards replies whose generation no longer matches. */
      const op = msg.op;
      const cid = typeof msg.clientId === "string" ? msg.clientId : "";
      if (!cid || cid.length > 256) {
        reply({ ok: false, error: "bad zl:domInspect clientId" });
        break;
      }
      if (op === "authorize") {
        /* Ship 2: the storage grant rides the authorize handshake, so
           the engine session and the page bridge can never disagree. */
        const storage = (msg as { storage?: unknown }).storage === true;
        e.waitUntil(
          domInspectAuthorize(cid, 3000, { storage }).then((r) => reply(r), (err) => reply({ ok: false, error: String(err) })),
        );
      } else if (op === "revoke") {
        reply({ ok: domInspectRevoke(cid) });
      } else if (op === "snapshot" || op === "styles" || op === "console" || op === "highlight" || op === "storage") {
        const nodeId = typeof msg.nodeId === "number" && msg.nodeId >= 0 && msg.nodeId <= 100000
          ? Math.floor(msg.nodeId)
          : undefined;
        e.waitUntil(
          domInspectRequest(cid, op, nodeId).then(
            (r) => reply(r),
            (err) => reply({ ok: false, error: String(err) }),
          ),
        );
      } else {
        reply({ ok: false, error: "bad zl:domInspect op" });
      }
      break;
    }
    default:
      reply({ ok: false, error: "unknown message" });
  }
}

export async function handleControlEvent(
  e: ExtendableMessageEvent,
  deps: ControlDeps,
): Promise<void> {
  /* Issue #17: the restored route shape settles asynchronously; a
     cold-start ping must not report the default shape mid-restore.
     Registry-dependent answers also wait for the restart-safe
     init, so a just-restarted worker serves real state. */
  const msg = e.data as ControlMessage;
  const port = e.ports[0];
  const reply = (payload: unknown) => port?.postMessage(payload);
  /* #550 ship 2: strict privacy mode refuses every diagnostic surface
     that can name pages, URLs or page content. The toggle itself is
     never refused, so the host can always leave the mode; the refused
     list is data in privacy.ts, kept out of PAGE_MESSAGES so a proxied
     page can neither read nor set it. */
  if (isStrictPrivacy() && STRICT_REFUSED.has(String(msg?.type))) {
    reply({ ok: false, error: "strict privacy mode: diagnostic surface refused" });
    return;
  }
  /* #495: Doctor must answer even when boot is wedged. It is never
     reachable from a proxied page, and it avoids dispatchCore's
     legacy cookie-context bookkeeping and all outbound traffic by
     default. The host owns any optional MCP exposure. */
  if (msg?.type === "zl:doctor") {
    if (senderIsProxiedPage(e)) {
      reply({ ok: false, error: "host-only control message" });
      return;
    }
    const boot = await observeDoctorBoot(deps.ready);
    let clientControl: "pass" | "fail" | "unknown" | undefined;
    if (msg.clientId !== undefined) {
      if (typeof msg.clientId !== "string" || msg.clientId.length < 1 || msg.clientId.length > 256) {
        clientControl = "fail";
      } else {
        try {
          const selected = await self.clients.get(msg.clientId);
          if (!selected?.url) clientControl = "fail";
          else {
            const u = new URL(selected.url);
            clientControl = u.origin === self.location.origin &&
              senderIsProxiedPath(u.pathname, u.search) ? "pass" : "fail";
          }
        } catch {
          clientControl = "unknown";
        }
      }
    }
    const scriptUrl = self.location?.href;
    const assets = msg.probeAssets === true ?
      await probeDoctorAssets(scriptUrl ?? "", fetch, 1500, self.registration?.scope) : [];
    const report = buildDoctor({
      engineVersion: ZEOLITE_VERSION,
      boot,
      scriptUrl,
      registrationScope: self.registration?.scope,
      expectedScope: typeof msg.expectedScope === "string" && msg.expectedScope.length <= 1024 ? msg.expectedScope : undefined,
      expectedVersion: typeof msg.expectedVersion === "string" && msg.expectedVersion.length <= 96 ? msg.expectedVersion : undefined,
      degraded: getEngineDegraded() !== null,
      transport: transportState(),
      selectedEngine: currentEngine(),
      relay: relayAvailable(),
      alternateWisp: altConfigured(),
      primaryWisp: primaryWispUrl(),
      policy: policyDoctorState(),
      rules: rulesDoctorState(),
      siteconfig: siteconfigDoctorState(),
      clientControl,
      routeCustody: routeCodec(),
    }, assets);
    reply({ ...report, kdl: msg.format === "kdl" ? doctorKdl(report) : undefined });
    return;
  }
  /* #494: live request identity is checked by the worker, never
     inferred from a user-supplied tab label. Unlike legacy getDiag,
     a missing client or trace fails closed; no global-ring fallback.
     This is deliberately a request-scoped V1 exporter, not a claim
     of document-lifetime isolation. */
  if (msg?.type === "zl:exportDiagnostics") {
    if (senderIsProxiedPage(e)) {
      reply({ ok: false, error: "host-only control message" });
      return;
    }
    const id = msg.clientId;
    const trace = msg.traceId;
    if (typeof id !== "string" || id.length < 1 || id.length > 256 ||
        typeof trace !== "string" || trace.length > 64 ||
        !/^zl-t[a-z0-9]+-[a-z0-9]+$/.test(trace) ||
        traceClient(trace) !== id) {
      reply({ ok: false, status: "identity-unavailable" });
      return;
    }
    let client: Client | undefined;
    try { client = await self.clients.get(id); }
    catch { /* client enumeration unavailable or stale: fail closed */ }
    let valid = false;
    if (client?.url) {
      try {
        const u = new URL(client.url);
        valid = u.origin === self.location.origin &&
          senderIsProxiedPath(u.pathname, u.search);
      } catch { /* client URL is not an attributable proxied page */ }
    }
    if (!valid) {
      reply({ ok: false, status: "identity-unavailable" });
      return;
    }
    const report = buildCompatibilityReport({
      clientId: id, traceId: trace, engineVersion: ZEOLITE_VERSION,
      generation: netLogGeneration(), now: Date.now(),
      diagnostics: DIAG.eventsSince(0, id),
      network: netLogSince(0, id),
      tracing: tracingSnapshot(0).entries,
    });
    reply({ ok: true, ...report, kdl: compatibilityKdl(report) });
    return;
  }
  /* #451: per-attempt captcha trace snapshot. Host-only like the two
     exports above (a proxied page must not read other sessions'
     challenge activity); read-only, so no boot gating either. */
  if (msg?.type === "zl:captchaTrace") {
    if (senderIsProxiedPage(e)) {
      reply({ ok: false, error: "host-only control message" });
      return;
    }
    reply({ ok: true, ...CAPTCHA_TRACE.snapshot() });
    return;
  }
  await deps.ready;

  /* Bug-scout (#41): a proxied page must not drive the control plane
     (read the net log, flip the jar, tear the engine down). Page-facing
     messages only; everything else needs a host sender. #48:
     extension-origin pages are extension code, not host pages - the
     sole exception is zl:extPage, and only from the client registered
     as that exact extension's page (the case re-checks it). */
  if (senderIsProxiedPage(e) && !PAGE_MESSAGES.has(String(msg?.type))) {
    const src = e.source as Client | null;
    const srcId = src && src.url ? src.id : "";
    const isExtPageCall =
      msg?.type === "zl:extPage" &&
      typeof msg?.extId === "string" &&
      srcId !== "" &&
      pageClientOf(srcId) === msg.extId;
    if (!isExtPageCall) {
      reply({ ok: false, error: "host-only control message" });
      return;
    }
  }

    if (msg && EXT_CONTROL_TYPES.has(msg.type)) {
    await dispatchExtControl(msg, { e, reply });
  } else if (msg && MODULE_CONTROL_TYPES.has(msg.type)) {
    await dispatchModuleControl(msg, { e, reply });
  } else {
    await dispatchCore(msg, { e, reply, port, persistRoute: deps.persistRoute });
  }

}

// Registry of the core zl: message types (#90): exactly the labels the
// switch in dispatchCore below handles. Plain data, so it survives the
// minified build intact; control.test.ts pins it against that switch, so
// the dispatch and the registry can never drift apart.
export const CORE_CONTROL_TYPES: ReadonlySet<string> = new Set([
  "zl:ping", "zl:config", "zl:wispAuth", "zl:mint", "zl:decodeRoutes", "zl:navHandle", "zl:navRecord", "zl:pageError", "zl:shimError", "zl:adblock", "zl:rules", "zl:jarProfile", "zl:getJars", "zl:clearJar", "zl:transport", "zl:tracing", "zl:getTracing", "zl:siteRoute", "zl:wsOpen", "zl:docCookie", "zl:cosmeticTokens", "zl:spa404", "zl:dlIntent", "zl:getVirtualOrigin", "zl:embedderOrigin", "zl:getEmbedder", "zl:learnEmbedder", "zl:fingerprint", "zl:recordStart", "zl:recordStop", "zl:find", "zl:downloads", "zl:cancelDownload", "zl:pauseDownload", "zl:resumeDownload", "zl:saveDownload", "zl:exportSession", "zl:importSession", "zl:sameSite", "zl:teardown", "zl:getNetLog", "zl:getDiag", "zl:doctor", "zl:exportDiagnostics", "zl:captchaTrace", "zl:domInspect", "zl:privacy", "zl:loadState", "zl:relayRegister", "zl:reloadBypass", "zl:navLoopBypass", "zl:wispRegister", "zl:wispPrimary", "zl:guestHost", "zl:guestSpawn", "zl:guestTerminate", "zl:guestRegister", "zl:guestUnregister",
]);


/** #250: the message listener that keeps the event alive for the
    whole handler. waitUntil is called synchronously inside the
    listener (the browser only honors a lifetime extension made
    there); a handler error is caught so it can never surface as an
    unhandled rejection: recorded as a RUNTIME diag and, when the
    message carried a reply port, answered with a structured
    error. */
export function messageListener(deps: ControlDeps) {
  return (e: ExtendableMessageEvent): void => {
    e.waitUntil(
      handleControlEvent(e, deps).catch((err) => {
        DIAG.failure({
          category: "RUNTIME",
          cause: "failure",
          message: "control-plane message handler failed",
          technicalReason: String(err),
        });
        try {
          (e.ports[0] as PortLike | undefined)?.postMessage({ ok: false, error: "control handler failed" });
        } catch {
          /* reply port already dead: nothing to answer */
        }
      })
        /* #254: keep jar persistence alive for the whole message
           event; flushJarPersist never throws. */
        .then(() => (e.data as ControlMessage)?.type === "zl:doctor" ||
          (e.data as ControlMessage)?.type === "zl:exportDiagnostics" ||
          (e.data as ControlMessage)?.type === "zl:captchaTrace" ? undefined : flushJarPersist()),
    );
  };
}
