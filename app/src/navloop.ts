
import { DIAG, type DiagEvent } from "./diag";

export const NAVLOOP_WINDOW_MS = 30_000;
export const NAVLOOP_THRESHOLD = 3;
const NAVLOOP_CAP = 128;
/* Unanswered-upstream sampling: bounded, only recent rows count. */
const UNANSWERED_WINDOW_MS = 60_000;
const UNANSWERED_SAMPLES = 4;
const UNANSWERED_SAMPLE_URL_MAX = 120;

export interface NavLoopHit {
  url: string;
  ts: number;
  clientId: string;
  destination: string;
  traceId?: string;
  
  user?: boolean;
}

let hits: NavLoopHit[] = [];


export function navLoopVerdict(
  windowHits: NavLoopHit[],
  dest: string,
  now: number,
): { count: number; spanMs: number } | null {
  const same = windowHits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length < NAVLOOP_THRESHOLD) return null;
  return { count: same.length, spanMs: now - same[0].ts };
}


export function unansweredUpstreams(now: number): { total: number; samples: string[] } {
  const all = DIAG.eventsSince(0);
  const byTrace = new Map<string, DiagEvent[]>();
  for (const ev of all) {
    if (!ev.traceId) continue;
    const arr = byTrace.get(ev.traceId);
    if (arr) arr.push(ev);
    else byTrace.set(ev.traceId, [ev]);
  }
  let total = 0;
  const samples: string[] = [];
  for (const evs of byTrace.values()) {
    const req = evs.find((x) => x.stage === "UPSTREAM_REQUEST");
    if (!req) continue;
    const settled = evs.some((x) => x.seq > req.seq && x.stage !== "UPSTREAM_REQUEST");
    if (settled) continue;
    total++;
    if (samples.length < UNANSWERED_SAMPLES && req.url && now - req.ts <= UNANSWERED_WINDOW_MS) {
      samples.push(
        req.url.length > UNANSWERED_SAMPLE_URL_MAX
          ? req.url.slice(0, UNANSWERED_SAMPLE_URL_MAX) + "..."
          : req.url,
      );
    }
  }
  return { total, samples };
}

export function recordNavigationAt(
  dest: string,
  clientId: string | undefined,
  now: number,
  destination = "",
  traceId?: string,
  user = false,
): void {
  hits.push({ url: dest, ts: now, clientId: clientId ?? "", destination, traceId, user });
  while (hits.length > 0 && now - hits[0].ts > NAVLOOP_WINDOW_MS) hits.shift();
  if (hits.length > NAVLOOP_CAP) hits = hits.slice(-NAVLOOP_CAP);
  const verdict = navLoopVerdict(hits, dest, now);
  if (!verdict || !clientId) return;
  const un = unansweredUpstreams(now);
  const unPart =
    un.total > 0
      ? "; " + un.total + " upstream request(s) with no response row" +
        (un.samples.length ? " e.g. " + un.samples.join(", ") : "")
      : "";
  const trace = DIAG.trace(clientId);
  DIAG.emit({
    traceId: trace,
    requestId: trace,
    category: "NAVIGATION",
    severity: "warning",
    stage: "REQUEST_INTERCEPTED",
    message:
      "navigation loop: " + verdict.count + " navigate-mode requests to " + dest +
      " within " + (Math.round(verdict.spanMs / 100) / 10) + "s across client generations (#745, destination=" + (destination || "?") + ")" + unPart,
    technicalReason:
      "repeated same-destination navigations; each reload mints a new client id, so earlier rows sit outside the live document's scoped export - this row is scoped to the current client on purpose",
    url: dest,
  });
}

export function recordNavigation(
  dest: string,
  clientId: string | undefined,
  traceId?: string,
  destination?: string,
  user = false,
): void {
  recordNavigationAt(dest, clientId, Date.now(), destination ?? "", traceId, user);
}


const NAVLOOP_BYPASS_CAP = 64;
const bypasses = new Set<string>();

export function armNavLoopBypass(dest: string): void {
  if (!/^https?:\/\//i.test(dest)) return;
  bypasses.add(dest);
  if (bypasses.size > NAVLOOP_BYPASS_CAP) {
    const oldest = bypasses.values().next().value;
    if (oldest !== undefined) bypasses.delete(oldest);
  }
}


export function navLoopBlockedAt(dest: string, now: number): boolean {
  if (bypasses.has(dest)) {
    bypasses.delete(dest);
    return false;
  }
  const same = hits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length < NAVLOOP_THRESHOLD) return false;
  
  const perClient = new Map<string, number>();
  for (const h of same) {
    if (h.clientId === "") continue;
    perClient.set(h.clientId, (perClient.get(h.clientId) ?? 0) + 1);
  }
  let repeated = false;
  for (const n of perClient.values()) {
    if (n >= 2) {
      repeated = true;
      break;
    }
  }
  if (!repeated) return false;
  const last = same[same.length - 1];
  if (last.user) return false;
  return true;
}

export function navLoopBlocked(dest: string): boolean {
  return navLoopBlockedAt(dest, Date.now());
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}


export function navLoopBreakHtml(dest: string): string {
  const safe = JSON.stringify(dest);
  return "<!doctype html><meta charset=utf-8><title>Reload loop paused</title>" +
    '<body style="font:14px/1.5 system-ui,sans-serif;max-width:34rem;margin:48px auto;padding:0 16px">' +
    '<h1 style="font-size:16px">This site kept reloading itself</h1>' +
    "<p>The engine paused the reload loop for <code>" + escapeHtml(dest) + "</code> after repeated reloads within a few seconds.</p>" +
    '<p><button id="zl-b" style="font:inherit;padding:6px 14px">Reload once</button></p>' +
    "<script>(function(){var d=" + safe + ";var b=document.getElementById('zl-b');" +
    "b.onclick=function(){var sw=navigator.serviceWorker&&navigator.serviceWorker.controller;" +
    "if(sw){var ch=new MessageChannel();ch.port1.onmessage=function(){location.reload();};" +
    "sw.postMessage({type:'zl:navLoopBypass',dest:d},[ch.port2]);setTimeout(function(){location.reload();},1500);}" +
    "else{location.reload();}};})();</scr" + "ipt></body>";
}

/* Test seam: reset the window between tests. */
export function navLoopResetForTests(): void {
  hits = [];
  bypasses.clear();
}
