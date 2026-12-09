

import { buildNavHandleUrl, buildNavSetUrl, currentPrefix, decodeClientUrl, decodeCommittedHandle, encodeDest, encodeNavHandle, mintableDest, NAVH, NAVH_TTL_MS, queryHandlePathShaped, recoverJoinedPath, recoverSchemeGlued, setScheme, validSchemePrefix, routeCodec } from "./codec";
import { navGet, navPut } from "./navstore";
import type { JarConflictRule } from "./cookies";
import { cookieStoreOp, documentCookieRead, documentCookieWrite, flushJarPersist, jarClear, jarClearScope, jarClientHasRoot, jarEnumeration, jarMerge, jarProfileState, jarReplace, jarSnapshot, inheritJarClient, markJarClientUnbound, registerJarNavHandle, setJarProfile, setSameSitePolicy } from "./cookies";
import type { FacadeCookie } from "./cookies";
import { PAGE_MESSAGES, isProxiedClientId, senderIsHostPage, senderIsProxiedPath } from "./cpgate";
import { armNavLoopBypass } from "./navloop";
import { handleCosmeticTokens } from "./cosmetic-tokens";

import { isStrictPrivacy, setStrictPrivacy, STRICT_REFUSED } from "./privacy";
import { GUEST_SCRIPT_MAX, guestRegisterHost, guestSpawn, guestTerminate, guestTerminateAll, guestUnregister, requestGuestHost, type GuestPortLike } from "./kernel/guests/executor";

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

import { DL } from "./downloads";
import { EXT_CONTROL_TYPES, dispatchExtControl } from "./extensions/control";
import { MODULE_CONTROL_TYPES, dispatchModuleControl } from "./modules/control";
import { ALARMS } from "./extensions/alarms";
import { BOOKMARKS } from "./extensions/bookmarks";
import { HISTORY } from "./extensions/history";
import { DNR } from "./extensions/dnr";
import { extensions } from "./extensions/manager";
import { setBrowsingDataCacheDropper, setBrowsingDataDownloadClear, setBrowsingDataGuestTerminator } from "./extensions/browsingdata";

setBrowsingDataCacheDropper(pageCacheClear);

setBrowsingDataDownloadClear((filter) => DL.clearHistory(filter));
setBrowsingDataGuestTerminator(() => guestTerminateAll());

void ALARMS.hydrate();

void BOOKMARKS.hydrate();

void HISTORY.hydrate();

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


const DECODE_ROUTES_MAX = 64;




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
    | "zl:wantLazy"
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
  
  expectedScope?: string;
  expectedVersion?: string;
  
  probeAssets?: boolean;
  
  format?: "kdl";
  extId?: string;
  msg?: unknown;
  /** #542 signed modules: bundle for zl:modulesInstall. */
  module?: unknown;
  
  moduleId?: string;
  keyId?: string;
  
  prefix?: string;
  
  scheme?: string;
  
  httpsUpgrade?: boolean;
  
  spoolUploads?: boolean;
  
  replayCapMb?: number;
  
  imageLazy?: boolean;
  
  adaptiveTransit?: boolean;
  
  locationTargeting?: boolean;
  
  navHandles?: boolean;
  
  queryRoutes?: boolean;
  
  coi?: boolean;
  
  bodyCapture?: boolean;
  
  strictOpacity?: boolean;
  
  strict?: boolean;
  
  storage?: boolean;
  
  nav?: boolean;
  
  engine?: "libcurl" | "epoxy";
  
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
  
  traceId?: string;
  
  wispAuth?: { op: "set" | "clear"; endpoint?: string; username?: string; password?: string };
  /** zl:wsOpen: page WebSocket bridge destination + protocols. */
  url?: string;
  protocols?: string[];
  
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
  
  profile?: unknown;
  /** zl:recordStart: caller-supplied recording id. */
  recId?: string;
  /** zl:installExt: packaged (.xpi/.zip) bytes. */
  bytes?: Uint8Array;
  /** zl:installExtFiles: unpacked directory listing, path -> bytes. */
  files?: Array<[string, Uint8Array]>;
  
  dest?: string;
  /** zl:find command: search, step or clear. */
  cmd?: "find" | "next" | "prev" | "clear";
  /** zl:find search pattern (cmd "find"). */
  pattern?: string;
  
  options?: { caseSensitive?: boolean; wholeWord?: boolean; wrap?: boolean };
  
  routes?: unknown[];
  
  op?: "authorize" | "revoke" | "snapshot" | "styles" | "console";
  /** zl:domInspect styles op: the snapshot node index. */
  nodeId?: number;
}


let finderSource: Promise<string | null> | null = null;

let lastFingerprintKey: string | null = null;
let lastRulesUa: unknown = undefined;
function loadFinderSource(): Promise<string | null> {
  finderSource ??= fetch(new URL("finder.js", self.location.href))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  return finderSource;
}


let lazyShimSource: Promise<string | null> | null = null;
function loadLazyShimSource(): Promise<string | null> {
  lazyShimSource ??= fetch(new URL("lazy-shims.js", self.location.href))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  return lazyShimSource;
}


function senderOrigin(e: ExtendableMessageEvent): string | null {
  const client = e.source;
  if (client && "url" in client) {
    return senderVirtualOrigin(client.url, self.location.origin);
  }
  return null;
}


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


const WS_PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,255}$/;
function wsProtocolsValid(protocols: unknown): boolean {
  if (protocols === undefined || protocols === null) return true;
  
  if (!Array.isArray(protocols)) return true;
  const seen = new Set<string>();
  for (const p of protocols) {
    if (typeof p !== "string" || !WS_PROTOCOL_TOKEN.test(p)) return false;
    if (seen.has(p)) return false;
    seen.add(p);
  }
  return true;
}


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



function senderIsProxiedPage(e: ExtendableMessageEvent): boolean {
  
  const src = e.source as Client | null;
  if (!src || !src.url) return true;
  
  if (isProxiedClientId(src.id)) return true;
  return !senderIsHostPage(src.url, self.location.origin);
}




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
    
    case "zl:doctor":
    case "zl:exportDiagnostics":
    case "zl:captchaTrace":
      reply({ ok: false, error: "host-only diagnostic preflight required" });
      break;
    case "zl:wantLazy": {
      /* #821: a proxied page asks for an on-demand shim payload; answer
         with the code so bootstrap/lazy.ts can eval + install it. */
      const name = (msg as unknown as { name?: unknown }).name;
      if (typeof name !== "string" || !/^[a-z]{2,24}$/.test(name) || !senderIsProxiedPage(e)) {
        reply({ ok: false, error: "bad zl:wantLazy" });
        break;
      }
      const code = await loadLazyShimSource();
      if (code === null) {
        reply({ ok: false, error: "lazy shim bundle unavailable" });
        break;
      }
      try {
        sourceClient?.postMessage({ type: "zl:lazy", name, code });
        reply({ ok: true });
      } catch {
        reply({ ok: false, error: "post failed" });
      }
      break;
    }
    case "zl:relayRegister": {
      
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
      
      const gr = msg as unknown as { scriptURL?: unknown; scope?: unknown };
      
      const grSrc = e.source as (Client & { id?: string }) | null;
      const grTrace =
        grSrc && typeof grSrc.id === "string" && grSrc.id ? DIAG.trace(grSrc.id) : undefined;
      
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
      
      guestSpawn(
        { pageUrl: identity.origin + "/", scriptURL: identity.scriptURL, scope: identity.scope, script, confirm: true },
        (r) => {
          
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
      
      if (typeof msg.url === "string" && setPrimaryWisp(msg.url)) {
        void persistRoute(currentPrefix());
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "primary wisp needs a ws(s):// url or an empty string" });
      }
      break;
    }
    case "zl:wispRegister": {
      
      if (typeof msg.url === "string" && (msg.url === "" || msg.url.startsWith("ws://") || msg.url.startsWith("wss://"))) {
        altRegister(msg.url);
        
        void persistRoute(currentPrefix());
        reply({ ok: true });
      } else {
        reply({ ok: false, error: "wisp registration needs a ws(s):// url or an empty string" });
      }
      break;
    }
    case "zl:wispAuth": {
      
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
      
      reply({
        ok: true,
        version: ZEOLITE_VERSION,
        degraded: getEngineDegraded(),
        prefix: currentPrefix(),
        
        scheme: "b64u",
        httpsUpgrade: isHttpsUpgrade(),
        
        imageLazy: isImageLazy(), adaptiveTransit: adaptiveTransitEnabled(),
        
        locationTargeting: locationTargetingEnabled(),
        
        navHandles: navHandlesEnabled(),
        /* Injector phase 2: the live query-shape opt-in. */
        queryRoutes: queryRoutesEnabled(),
        
        bodyCapture: bodyCaptureEnabled(),
        
        strictOpacity: strictOpacityEnabled(),
        custody: routeCodec(),
        experimental: experimentalSnapshot(),
        profile: jarProfileState((e.source as { id?: string } | null)?.id),
        wispAuth: wispAuthStatus(),
        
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
      
      if (typeof msg.scheme === "string" && msg.scheme !== "b64u") {
        reply({ ok: false, error: "scheme removed: routes are b64u only (#32)" });
        break;
      }
      
      
      if (msg.prefix !== undefined && !validSchemePrefix(msg.prefix)) {
        reply({
          ok: false,
          error:
            'bad prefix: expected "/<segment>/" (letters, digits, _ or -, up to 32 chars, no engine-reserved root)',
        });
        break;
      }
      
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
      
      if (typeof msg.imageLazy === "boolean") setImageLazy(msg.imageLazy);
      
      if (typeof msg.adaptiveTransit === "boolean") setAdaptiveTransit(msg.adaptiveTransit);
      
      if (typeof msg.locationTargeting === "boolean") setLocationTargeting(msg.locationTargeting);
      /* #63: same migration-window rule for the ?url= refusal. */
      if (typeof msg.navHandles === "boolean") setNavHandles(msg.navHandles);
      
      if (typeof msg.queryRoutes === "boolean") setQueryRoutes(msg.queryRoutes);
      
      if (typeof msg.coi === "boolean") setCoi(msg.coi);
      if (typeof msg.bodyCapture === "boolean") setBodyCapture(msg.bodyCapture);
      /* #609: same rule for the strict-opacity custody policy. */
      if (typeof msg.strictOpacity === "boolean") setStrictOpacity(msg.strictOpacity);
      
      if (typeof msg.prefix === "string") setScheme(msg.prefix);
      
      void persistRoute(currentPrefix());
      reply({ ok: true, prefix: currentPrefix(), scheme: "b64u", httpsUpgrade: isHttpsUpgrade(), imageLazy: isImageLazy(), adaptiveTransit: adaptiveTransitEnabled(), locationTargeting: locationTargetingEnabled(), navHandles: navHandlesEnabled(), queryRoutes: queryRoutesEnabled(), strictOpacity: strictOpacityEnabled(), spoolUploads: spoolUploadsEnabled(), replayCapMb: replayCapMbValue(), experimental: experimentalSnapshot() });
      break;
    }
    case "zl:reloadBypass":
      
      setReloadBypass(true);
      reply({ ok: true });
      break;
    case "zl:mint": {
      
      if (typeof msg.dest !== "string" || !mintableDest(msg.dest)) {
        reply({ ok: false, error: "mint needs an absolute http(s) dest" });
        break;
      }
      
      const sourceId = e.source && "id" in e.source ? e.source.id : undefined;
      const home = contextOf(VCTX, sourceId)?.targetOrigin ?? senderOrigin(e) ?? undefined;
      const dest = virtualHcaptchaFrameFragment(msg.dest, self.location.origin, home);
      
      const hash = dest.indexOf("#");
      let body = hash < 0 ? dest : dest.slice(0, hash);
      const tail = hash < 0 ? "" : dest.slice(hash);
      
      try {
        const ju = new URL(body);
        const jrec = recoverJoinedPath(ju.pathname);
        if (jrec !== null) body = jrec + ju.search;
      } catch {
        
      }
      
      if (strictOpacityEnabled() && routeCodec() === "legacy") {
        reply({
          ok: false,
          error: "mint refused: strict opacity is on and no route key is active (storage degraded); a legacy route would expose the destination",
        });
        break;
      }
      
      
      const mintRoot =
        msg.nav === true && contextOf(VCTX, sourceId)?.browsingSurface === true
          ? sourceId
          : undefined;
      
      const ns = msg.nav === true && queryRoutesEnabled()
        ? buildNavSetUrl(msg.dest, undefined, mintRoot)
        : null;
      
      const route = ns !== null ? ns.url : encodeDest(body) + tail;
      
      reply({ ok: true, route, codec: routeCodec() });
      break;
    }
    case "zl:decodeRoutes": {
      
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
      
      if (typeof msg.dest !== "string" || !mintableDest(msg.dest)) {
        reply({ ok: false, error: "navHandle needs an absolute http(s) dest" });
        break;
      }
      
      
      const ns = queryRoutesEnabled()
        ? buildNavSetUrl(msg.dest, undefined, sourceClientId)
        : null;
      const url = ns ? ns.url : buildNavHandleUrl(msg.dest, undefined, sourceClientId);
      if (url === null) {
        reply({ ok: false, error: "navHandle unavailable: no route key (storage degraded); keep the legacy ?url= embed" });
        break;
      }
      registerJarNavHandle(ns ? NAVH + "/" + ns.token : url, sourceClientId);
      
      reply({ ok: true, url, codec: "keyed" });
      break;
    }
    case "zl:adblock":
      
      setRulesEnabled(msg.enabled !== false);
      reply({ ok: true });
      break;
    case "zl:rules":
      
      
      if (msg.ua !== lastRulesUa) {
        lastRulesUa = msg.ua;
        void pageCacheClear();
      }
      reply({ ok: true, count: setSiteOverrides(msg.rules, msg.ua) });
      break;
    case "zl:jarProfile":
      
      reply(setJarProfile(msg.profile, (e.source as { id?: string } | null)?.id));
      
      void pageCacheClear();
      break;
    case "zl:getJars":
      
      
      const jarViews = jarEnumeration((e.source as { id?: string } | null)?.id);
      reply({ ok: true, active: jarViews.find((p) => p.active)?.profile ?? jarProfileState(), profiles: jarViews });
      break;
    case "zl:clearJar": {
      
      const r = jarClearScope(msg.profile, msg.origin, (e.source as { id?: string } | null)?.id);
      
      if (r.ok) void pageCacheClear();
      e.waitUntil(
        (async () => {
          
          await flushJarPersist();
          reply(r.ok ? { ok: true, jars: r.jars, cookies: r.cookies } : { ok: false, error: r.error });
        })(),
      );
      break;
    }
        case "zl:transport": {
      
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
  
  const host = typeof (msg as { host?: unknown }).host === "string" ? (msg as { host?: string }).host : undefined;
  reply({ ok: true, inflight: loadInflight(host || undefined), streams: activeStreams(host || undefined) });
  break;
}
case "zl:tracing":
      
      setTracing(msg.enabled !== false);
      reply({ ok: true, enabled: msg.enabled !== false });
      break;
    case "zl:getTracing": {
      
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
      
      if (
        !port ||
        typeof msg.url !== "string" ||
        !/^wss?:/i.test(msg.url) ||
        !wsProtocolsValid(msg.protocols)
      ) {
        wsPreBridgeFail(port, typeof msg.url === "string" ? msg.url : "", "bad zl:wsOpen");
        break;
      }
      
      const viaRelay = relayAvailable();
      if (!viaRelay) {
        
        try {
          await wispTransport.ready();
        } catch {
          wsPreBridgeFail(port, msg.url, "transport unavailable");
          break;
        }
      }
      
      
      let wsOrigin: string | null = senderOrigin(e);
      
      let wsUrl = msg.url;
      try {
        const u = new URL(msg.url);
        
        if (u.host !== self.location.host && /^(wss?|https?)$/.test(u.host.toLowerCase()) && u.pathname.startsWith("//")) {
          const glued = recoverSchemeGlued(new URL(u.host.toLowerCase().replace(/^wss?$/, "https") + ":" + u.pathname + u.search));
          if (glued !== null) {
            const g = new URL(glued);
            g.protocol = u.protocol;
            wsUrl = g.href;
          }
        }
        
        if (u.host === self.location.host) {
          const srcId = (e.source as { id?: string } | null)?.id;
          let home = contextOf(VCTX, srcId)?.targetOrigin ?? null;
          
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
      
      e.waitUntil(handleCosmeticTokens(e));
      break;
    }
    case "zl:docCookie": {
      
      
      
      const origin = senderOrigin(e) ?? realmOriginFor((e.source as { id?: string } | null)?.id);
      if (!port || !origin) {
        reply({ ok: false, error: "bad zl:docCookie" });
        break;
      }
      
      type CsMsg = { op?: unknown; init?: unknown; rid?: unknown };
      const handle = (set?: unknown, cs?: CsMsg) => {
        
        const cid = (e.source as { id?: string } | null)?.id;
        if (typeof set === "string") documentCookieWrite(origin, set, cid);
        let items: FacadeCookie[] | undefined;
        let facadeError: string | undefined;
        if (cs && typeof cs === "object" && typeof cs.rid === "number") {
          const init = cs.init && typeof cs.init === "object" ? (cs.init as Record<string, unknown>) : undefined;
          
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
      
      const cid = (e.source as { id?: string } | null)?.id;
      if (cid) registerDocCookiePort(cid, port, origin);
      break;
    }
    case "zl:navRecord": {
      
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
      
      const origin = senderOrigin(e);
      if (origin) recordSpa404Report(origin, sourceClientId);
      break;
    }
    case "zl:dlIntent": {
      
      const p = msg as { url?: unknown; filename?: unknown };
      const url = typeof p.url === "string" ? p.url.slice(0, 8192) : "";
      const filename = typeof p.filename === "string" ? p.filename.slice(0, 512) : "";
      if (url) DL.registerIntent(url, filename, sourceClientId ?? "");
      break;
    }
    case "zl:getVirtualOrigin": {
      
      const src = e.source as { id?: string } | null;
      reply({ ok: true, vo: senderOrigin(e) ?? realmOriginFor(src?.id) });
      break;
    }
    case "zl:embedderOrigin": {
      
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
      
      let url: string | null = null;
      const src = e.source as Client | null;
      if (src && src.url) {
        try {
          url = decodeClientUrl(new URL(src.url, self.location.origin));
        } catch {
          url = null;
        }
      }
      
      if (url === null) {
        const ctx = contextOf(VCTX, src?.id);
        if (ctx) url = ctx.currentUrl;
      }
      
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
      
      
      await ensureSplitConfigSeededDeep();
      reply({ ok: true, origin: getEmbedderOrigin() || embedderOrigin || null, url, clientId: src?.id ?? null });
      break;
    }
    case "zl:learnEmbedder": {
      
      const learned = await learnEmbedderFromBootPage();
      reply({ ok: !!learned, origin: learned || null });
      break;
    }
    case "zl:fingerprint":
      
      
      {
        const fpKey = JSON.stringify(msg.profile ?? null);
        if (fpKey !== lastFingerprintKey) {
          lastFingerprintKey = fpKey;
          void pageCacheClear();
        }
        const r = setFingerprint(msg.profile ?? null);
        
        if (r.ok) setEpoxyUserAgent(r.profile ? r.profile.userAgent : (self.navigator?.userAgent ?? ""));
        
        if (r.ok)
          setEpoxyIdentityVoice(
            epoxyIdentityVoiceOf((msg.profile as { tlsVoice?: unknown } | null | undefined)?.tlsVoice),
          );
        reply(r);
      }
      break;
    case "zl:recordStart": {
      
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
      
      reply({ ok: DL.pause(id) });
      break;
    }
    case "zl:resumeDownload": {
      const id = msg.id;
      if (typeof id !== "string") {
        reply({ ok: false, error: "missing id" });
        break;
      }
      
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
            
            const cid = (e.source as { id?: string } | null)?.id;
            if (msg.mode === "merge") {
              const rule: JarConflictRule =
                msg.rule === "import-wins" || msg.rule === "keep-newest" ? msg.rule : "keep-existing";
              const counts = jarMerge(data.cookies, rule, cid);
              
              await flushJarPersist();
              reply({ ok: true, extra: data.extra ?? null, merged: counts });
            } else {
              jarReplace(data.cookies, cid);
              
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

      
      const since = (msg as { since?: number }).since ?? 0;
      const clientId = msg.clientId === undefined ? undefined : String(msg.clientId).slice(0, 256);
      reply({ ok: true, generation: netLogGeneration(), clientId: clientId ?? null, /* #711 C0 piggyback: */ loopLag: loopLagStats(), ...DIAG.snapshot(since, clientId) });
      break;
    }
    case "zl:privacy": {
      
      const strict = (msg as { strict?: unknown }).strict === true;
      setStrictPrivacy(strict);
      reply({ ok: true, strict });
      break;
    }
    case "zl:domInspect": {
      
      const op = msg.op;
      const cid = typeof msg.clientId === "string" ? msg.clientId : "";
      if (!cid || cid.length > 256) {
        reply({ ok: false, error: "bad zl:domInspect clientId" });
        break;
      }
      if (op === "authorize") {
        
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
  
  const msg = e.data as ControlMessage;
  const port = e.ports[0];
  const reply = (payload: unknown) => port?.postMessage(payload);
  
  if (isStrictPrivacy() && STRICT_REFUSED.has(String(msg?.type))) {
    reply({ ok: false, error: "strict privacy mode: diagnostic surface refused" });
    return;
  }
  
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
  
  if (msg?.type === "zl:captchaTrace") {
    if (senderIsProxiedPage(e)) {
      reply({ ok: false, error: "host-only control message" });
      return;
    }
    reply({ ok: true, ...CAPTCHA_TRACE.snapshot() });
    return;
  }
  await deps.ready;

  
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




// the dispatch and the registry can never drift apart.
export const CORE_CONTROL_TYPES: ReadonlySet<string> = new Set([
  "zl:ping", "zl:config", "zl:wispAuth", "zl:mint", "zl:decodeRoutes", "zl:navHandle", "zl:navRecord", "zl:pageError", "zl:shimError", "zl:adblock", "zl:rules", "zl:jarProfile", "zl:getJars", "zl:clearJar", "zl:transport", "zl:tracing", "zl:getTracing", "zl:siteRoute", "zl:wsOpen", "zl:docCookie", "zl:cosmeticTokens", "zl:spa404", "zl:dlIntent", "zl:getVirtualOrigin", "zl:embedderOrigin", "zl:getEmbedder", "zl:learnEmbedder", "zl:fingerprint", "zl:recordStart", "zl:recordStop", "zl:find", "zl:downloads", "zl:cancelDownload", "zl:pauseDownload", "zl:resumeDownload", "zl:saveDownload", "zl:exportSession", "zl:importSession", "zl:sameSite", "zl:teardown", "zl:getNetLog", "zl:getDiag", "zl:doctor", "zl:exportDiagnostics", "zl:captchaTrace", "zl:domInspect", "zl:privacy", "zl:loadState", "zl:relayRegister", "zl:reloadBypass", "zl:navLoopBypass", "zl:wispRegister", "zl:wispPrimary", "zl:guestHost", "zl:guestSpawn", "zl:guestTerminate", "zl:guestRegister", "zl:guestUnregister", "zl:wantLazy",
]);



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
        
        .then(() => (e.data as ControlMessage)?.type === "zl:doctor" ||
          (e.data as ControlMessage)?.type === "zl:exportDiagnostics" ||
          (e.data as ControlMessage)?.type === "zl:captchaTrace" ? undefined : flushJarPersist()),
    );
  };
}
