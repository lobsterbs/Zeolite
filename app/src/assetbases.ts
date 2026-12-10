import { DIAG } from "./diag";
import { isEngineAsset } from "./codec";

export type FlatFetch = (url: string, init: { method: string; headers: Headers }) => Promise<Response>;

const ASSET_BASES_PER_ORIGIN = 4;
const ASSET_BASES_TOTAL = 128;
const assetBases = new Map<string, string[]>();

const RECOVERY_CANDIDATE_TIMEOUT_MS = 8_000;

async function fetchCandidateWithTimeout(
  fetchUpstream: FlatFetch,
  url: string,
  headers: Headers,
): Promise<Response> {
  let timedOut = false;
  const attempt = fetchUpstream(url, { method: "GET", headers });

  attempt.then(
    (late) => {
      if (timedOut) late.body?.cancel().catch(() => undefined);
    },
    () => undefined,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("recovery candidate timed out"));
    }, RECOVERY_CANDIDATE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([attempt, bound]);
  } finally {
    clearTimeout(timer);
  }
}

const RECOVERABLE_DESTS = new Set(["script", "style", "image", "video", "audio", "font", "empty"]);

export function isRecoverableAssetDest(dest: string): boolean {
  return RECOVERABLE_DESTS.has(dest);
}

export function originOf(u: string): string {
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

export function recordAssetBase(initiator: string, assetUrl: string): void {
  const page = originOf(initiator);
  const asset = originOf(assetUrl);
  if (!page || !asset || page === asset) return;
  const cut = assetUrl.lastIndexOf("#");
  const clean = cut >= 0 ? assetUrl.slice(0, cut) : assetUrl;
  const dir = clean.slice(0, clean.lastIndexOf("/") + 1);
  if (!/^https?:/i.test(dir)) return;
  const list = assetBases.get(page) ?? [];
  const i = list.indexOf(dir);
  if (i >= 0) list.splice(i, 1);
  list.unshift(dir);
  if (list.length > ASSET_BASES_PER_ORIGIN) list.length = ASSET_BASES_PER_ORIGIN;
  assetBases.set(page, list);
  if (assetBases.size > ASSET_BASES_TOTAL) {
    const oldest = assetBases.keys().next();
    if (!oldest.done) assetBases.delete(oldest.value);
  }
}

export function isFlatPath(pathname: string): boolean {
  return /^\/[^/]+$/.test(pathname);
}

export function isRecoverableAssetPath(pathname: string): boolean {
  const segs = pathname.split("/").filter(Boolean);
  const last = segs.length ? segs[segs.length - 1] : "";
  if (!last) return false;
  if (segs.length === 1) return true;

  if (segs.length > 8) return false;
  if (/[0-9a-f]{6,}/i.test(last) || last.includes(".module.")) return true;

  return /^[^/]+\.[A-Za-z0-9_-]{6,12}\.[a-z0-9]{1,8}$/i.test(last);
}

export function assetBaseCount(initiator: string): number {
  return (assetBases.get(originOf(initiator)) ?? []).length;
}

function mimeOkFor(dest: string, ct: string): boolean {
  const c = (ct || "").split(";")[0].trim().toLowerCase();
  if (dest === "style") return c === "text/css";
  if (dest === "script") {
    return (
      c === "text/javascript" ||
      c === "application/javascript" ||
      c === "application/ecmascript" ||
      c.endsWith("+javascript")
    );
  }

  const octet = c === "application/octet-stream" || c === "binary/octet-stream";
  if (dest === "image") return c.startsWith("image/") || octet;
  if (dest === "video") return c.startsWith("video/") || octet;
  if (dest === "audio") return c.startsWith("audio/") || octet;
  if (dest === "font")
    return octet || c.includes("font") || c.includes("woff") || c.includes("ttf") || c.includes("otf");
  return octet || (c !== "" && c !== "text/html" && c !== "text/plain");
}

export async function recoverFlatAsset(
  initiator: string,
  target: string,
  dest: string,
  reqHeaders: Headers,
  fetchUpstream: FlatFetch,

  maxTries = ASSET_BASES_PER_ORIGIN,
): Promise<{ url: string; resp: Response } | null> {
  if (!isRecoverableAssetDest(dest)) return null;
  if (!initiator) return null;
  const page = originOf(initiator);
  const bases = assetBases.get(page) ?? [];

  const scriptDirs: string[] = [];
  for (const su of scriptUrls.get(page) ?? []) {
    const dir = su.slice(0, su.lastIndexOf("/") + 1);
    if (/^https?:/i.test(dir) && !scriptDirs.includes(dir)) scriptDirs.push(dir);
    if (scriptDirs.length >= ASSET_BASES_PER_ORIGIN) break;
  }
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (!isRecoverableAssetPath(u.pathname)) return null;
  const engineAsset = isEngineAsset(u.pathname);
  if (!engineAsset && bases.length === 0 && scriptDirs.length === 0) return null;
  const safe = new Headers();
  for (const h of ["user-agent", "accept", "accept-language"]) {
    const v = reqHeaders.get(h);
    if (v) safe.set(h, v);
  }
  if (engineAsset) {
    // engine asset: try the engine origin before recorded bases
    const eo = typeof self !== "undefined" && self.location ? self.location.origin : "";
    if (eo) {
      const cand = eo + u.pathname + u.search;
      try {
        const r = await fetchCandidateWithTimeout(fetchUpstream, cand, safe);
        if (r.ok && mimeOkFor(dest, r.headers.get("content-type") ?? "")) return { url: cand, resp: r };
        await r.body?.cancel().catch(() => undefined);
      } catch {
      }
    }
  }
  const flat = u.pathname.split("/").filter(Boolean).pop() || "";
  if (!flat) return null;

  if (dest === "empty") {
    const dot = flat.lastIndexOf(".");
    if (dot < 1 || flat.length - dot > 9) return null;
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const base of [...bases.slice(0, maxTries), ...scriptDirs]) {
    if (!seen.has(base)) {
      seen.add(base);
      candidates.push(base);
    }
  }
  for (const base of candidates) {
    let cand: URL;
    try {

      cand = new URL(flat + u.search, base);
    } catch {
      continue;
    }
    try {
      const r = await fetchCandidateWithTimeout(fetchUpstream, cand.href, safe);
      if (r.ok && mimeOkFor(dest, r.headers.get("content-type") ?? "")) return { url: cand.href, resp: r };
      await r.body?.cancel().catch(() => undefined);
    } catch {
    }
  }
  return null;
}

const SCRIPT_URLS_PER_ORIGIN = 8;
const SCRIPT_URLS_TOTAL = 64;
const scriptUrls = new Map<string, string[]>();

export function recordScriptUrl(initiator: string, url: string): void {
  const page = originOf(initiator);
  if (!page || !/^https?:/i.test(url)) return;
  const clean = url.split("#")[0];
  const list = scriptUrls.get(page) ?? [];
  const i = list.indexOf(clean);
  if (i >= 0) list.splice(i, 1);
  list.unshift(clean);
  if (list.length > SCRIPT_URLS_PER_ORIGIN) list.length = SCRIPT_URLS_PER_ORIGIN;

  scriptUrls.delete(page);
  scriptUrls.set(page, list);
  if (scriptUrls.size > SCRIPT_URLS_TOTAL) {
    const oldest = scriptUrls.keys().next();
    if (!oldest.done) scriptUrls.delete(oldest.value);
  }
}

const FLAG_SEG = /^([a-z][a-z0-9_-]{0,30})=/i;
const GOOGLE_FLAG_KEYS = new Set(["httpd", "exm", "ed", "cb", "m", "udm", "sxsrf", "sca_esv"]);
const MIN_GOOGLE_FLAGS = 2;
const FLAG_RECOVERY_REQUESTS_PER_CALL = 4;
const FLAG_RECOVERY_REQUESTS_PER_ORIGIN = 64;
const FLAG_RECOVERY_DISTINCT_TARGETS_PER_ORIGIN = 16;
const FLAG_RECOVERY_ORIGINS = 128;
const flagRecoveryRequests = new Map<string, number>();
const flagRecoveryTargets = new Map<string, Set<string>>();

interface GoogleMssPath {
  token: string;
  app: string;
  tail: string;
}

function parseGoogleMssPath(pathname: string): GoogleMssPath | null {
  const m = /^\/([A-Za-z0-9_-]{24,128})\/_\/mss\/([A-Za-z0-9._-]{1,80})\/_\/js\/(k=[^/]+(?:\/.*)?)$/.exec(pathname);
  return m ? { token: m[1], app: m[2], tail: m[3] } : null;
}

function parseGoogleStaticMssPath(pathname: string): GoogleMssPath | null {
  const m = /^\/_\/mss\/([A-Za-z0-9._-]{1,80})\/_\/js\/(k=[^/]+(?:\/.*)?)$/.exec(pathname);
  return m ? { token: "", app: m[1], tail: m[2] } : null;
}

export function isFlagSurgeryPath(pathname: string): boolean {
  const segs = pathname.split("/").filter(Boolean);
  const keys = segs.flatMap((s) => {
    const match = FLAG_SEG.exec(s);
    return match ? [match[1].toLowerCase()] : [];
  });
  return keys.filter((key) => GOOGLE_FLAG_KEYS.has(key)).length >= MIN_GOOGLE_FLAGS;
}

export async function recoverFlagSurgeryScript(
  initiator: string,
  target: string,
  reqHeaders: Headers,
  fetchUpstream: FlatFetch,
  traceId = "",
): Promise<{ url: string; resp: Response } | null> {
  const miss = (reason: string) => {
    if (!traceId) return;
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "REWRITE",
      severity: "warning",
      stage: "UPSTREAM_RESPONSE",
      message: "flag-surgery script recovery miss: " + reason,
      url: target,
    });
  };
  if (!initiator) return null;
  const pageOrigin = originOf(initiator);
  const cands = scriptUrls.get(pageOrigin) ?? [];
  if (cands.length === 0) {
    miss("no recorded script URLs for this origin");
    return null;
  }
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (!isFlagSurgeryPath(u.pathname)) return null;
  if (!pageOrigin) return null;

  const targetKey = u.origin + u.pathname + u.search;
  const attempted = flagRecoveryTargets.get(pageOrigin);
  if (attempted?.has(targetKey)) {
    miss("target URL already attempted");
    return null;
  }
  if ((attempted?.size ?? 0) >= FLAG_RECOVERY_DISTINCT_TARGETS_PER_ORIGIN) {
    miss("per-origin distinct-target budget already exhausted");
    return null;
  }

  const rememberTarget = (): void => {
    const targets = flagRecoveryTargets.get(pageOrigin) ?? new Set<string>();
    targets.add(targetKey);
    flagRecoveryTargets.delete(pageOrigin);
    flagRecoveryTargets.set(pageOrigin, targets);
    if (flagRecoveryTargets.size > FLAG_RECOVERY_ORIGINS) {
      const oldest = flagRecoveryTargets.keys().next();
      if (!oldest.done) {
        flagRecoveryTargets.delete(oldest.value);
        flagRecoveryRequests.delete(oldest.value);
      }
    }
  };

  const safe = new Headers();
  for (const h of ["user-agent", "accept", "accept-language"]) {
    const v = reqHeaders.get(h);
    if (v) safe.set(h, v);
  }
  const tried = new Set<string>();
  const uMss = parseGoogleMssPath(u.pathname);

  if (uMss) {
    const candidates = new Set<string>();
    for (const c of cands) {
      let cu: URL;
      try {
        cu = new URL(c);
      } catch {
        continue;
      }
      if (cu.origin !== u.origin || cu.origin !== pageOrigin) continue;
      const observed = parseGoogleMssPath(cu.pathname);
      if (!observed || observed.app !== uMss.app) continue;
      const prefix = cu.pathname.slice(0, cu.pathname.indexOf("/_/js/") + "/_/js/".length);
      candidates.add(cu.origin + prefix + uMss.tail + u.search);
    }

    const bridge: string[] = [];
    const modSeg = uMss.tail.split("/").pop() ?? "";
    if (modSeg.startsWith("m=") && /^[A-Za-z0-9,_-]{1,512}$/.test(modSeg.slice(2))) {
      for (const c of cands) {
        let cu: URL;
        try {
          cu = new URL(c);
        } catch {
          continue;
        }
        if (!/(^|\.)gstatic\.com$/i.test(cu.hostname)) continue;
        const gss = parseGoogleStaticMssPath(cu.pathname);
        if (!gss || gss.app !== uMss.app) continue;
        if (!(cu.pathname.split("/").pop() ?? "").startsWith("m=")) continue;
        const spine = cu.pathname.slice(0, cu.pathname.lastIndexOf("/") + 1);
        const candUrl = cu.origin + spine + modSeg + u.search;
        if (!bridge.includes(candUrl)) bridge.push(candUrl);
        if (bridge.length >= FLAG_RECOVERY_REQUESTS_PER_CALL) break;
      }
    }
    if (candidates.size === 0 && bridge.length === 0) {
      miss("no observed Google mss script base for app " + uMss.app);
      return null;
    }
    rememberTarget();
    for (const candUrl of [...candidates, ...bridge].slice(0, FLAG_RECOVERY_REQUESTS_PER_CALL)) {
      if ((flagRecoveryRequests.get(pageOrigin) ?? 0) >= FLAG_RECOVERY_REQUESTS_PER_ORIGIN) {
        miss("per-origin candidate request budget exhausted");
        return null;
      }
      if (tried.has(candUrl)) continue;
      tried.add(candUrl);
      const attempts = (flagRecoveryRequests.get(pageOrigin) ?? 0) + 1;
      flagRecoveryRequests.delete(pageOrigin);
      flagRecoveryRequests.set(pageOrigin, attempts);
      if (flagRecoveryRequests.size > FLAG_RECOVERY_ORIGINS) {
        const oldest = flagRecoveryRequests.keys().next();
        if (!oldest.done) {
          flagRecoveryRequests.delete(oldest.value);
          flagRecoveryTargets.delete(oldest.value);
        }
      }
      try {
        const r = await fetchUpstream(candUrl, { method: "GET", headers: safe });
        if (r.ok && mimeOkFor("script", r.headers.get("content-type") ?? "")) {
          if (bridge.includes(candUrl) && traceId) {
            DIAG.emit({
              traceId,
              requestId: traceId,
              category: "REWRITE",
              severity: "info",
              stage: "UPSTREAM_RESPONSE",
              message: "gstatic mss bridge recovered a refused token-form module script (#710)",
              url: target,
            });
          }
          return { url: candUrl, resp: r };
        }
        await r.body?.cancel().catch(() => undefined);
      } catch {
      }
    }
    miss(tried.size + " observed mss bases and gstatic bridge candidates answered without JavaScript");
    return null;
  }

  if ((flagRecoveryRequests.get(pageOrigin) ?? 0) >= FLAG_RECOVERY_REQUESTS_PER_ORIGIN) {
    miss("per-origin candidate request budget exhausted");
    return null;
  }
  rememberTarget();
  for (const c of cands.slice(0, 3)) {
    let cu: URL;
    try {
      cu = new URL(c);
    } catch {
      continue;
    }
    const segs = cu.pathname.split("/");
    const fi = segs.findIndex((sg) => FLAG_SEG.test(sg));
    const bases: string[] = [];
    if (fi > 0) {
      const cut = segs.slice(0, fi).join("/");
      if (!bases.includes(cut)) bases.push(cut);
    }
    const dir = cu.pathname.slice(0, cu.pathname.lastIndexOf("/") + 1).replace(/\/$/, "");
    if (!bases.includes(dir)) bases.push(dir);
    const tails = [u.pathname];
    const stripped = u.pathname.replace(/^\/[^/]+\//, "/");
    if (stripped !== u.pathname) tails.push(stripped);
    for (const b of bases) {
      for (const tail of tails) {
        const candUrl = cu.origin + b + tail + (u.search || "");
        if (tried.has(candUrl)) continue;
        if (tried.size >= FLAG_RECOVERY_REQUESTS_PER_CALL) {
          miss("stopped at the per-call cap after " + tried.size + " candidates");
          return null;
        }
        if ((flagRecoveryRequests.get(pageOrigin) ?? 0) >= FLAG_RECOVERY_REQUESTS_PER_ORIGIN) {
          miss("per-origin candidate request budget exhausted");
          return null;
        }
        tried.add(candUrl);
        const attempts = (flagRecoveryRequests.get(pageOrigin) ?? 0) + 1;
        flagRecoveryRequests.delete(pageOrigin);
        flagRecoveryRequests.set(pageOrigin, attempts);
        if (flagRecoveryRequests.size > FLAG_RECOVERY_ORIGINS) {
          const oldest = flagRecoveryRequests.keys().next();
          if (!oldest.done) {
            flagRecoveryRequests.delete(oldest.value);
            flagRecoveryTargets.delete(oldest.value);
          }
        }
        try {
          const r = await fetchUpstream(candUrl, { method: "GET", headers: safe });
          if (r.ok && mimeOkFor("script", r.headers.get("content-type") ?? "")) return { url: candUrl, resp: r };
          await r.body?.cancel().catch(() => undefined);
        } catch {
        }
      }
    }
  }
  miss(tried.size + " candidate URLs tried, none answered 200 + javascript");
  return null;
}

export function resetAssetBases(): void {
  assetBases.clear();
  scriptUrls.clear();
  flagRecoveryRequests.clear();
  flagRecoveryTargets.clear();
}
