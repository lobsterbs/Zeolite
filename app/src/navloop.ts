/* #745 pin 277: navigation-loop detector. The x.com reload spam reloads
   the document every few seconds, so the rows that explain the reload
   belong to dead generations and never reach the spamming document's
   own scoped export. This detector keeps a sliding window of decoded
   navigate-mode requests ACROSS generations and, once a destination
   repeats enough inside the window, emits a NAVIGATION warning row
   scoped to the CURRENT navigation's client (the minted trace carries
   the client id, so the row lands in the live generation's "this
   document" export). The same row carries the count of upstream
   requests that dispatched but never produced a response row, which
   is the "the boot API call hung" signature. Hot path stays cheap:
   one ring push per navigation, one DIAG row per navigation once the
   threshold is met, one bounded ring scan per verdict. */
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
}

let hits: NavLoopHit[] = [];

/** Pure verdict: how many hits for dest are inside the window at now. */
export function navLoopVerdict(
  windowHits: NavLoopHit[],
  dest: string,
  now: number,
): { count: number; spanMs: number } | null {
  const same = windowHits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length < NAVLOOP_THRESHOLD) return null;
  return { count: same.length, spanMs: now - same[0].ts };
}

/** Upstream requests that dispatched but never produced a later row on
   the same trace. Heuristic by design: the ring is the only evidence,
   and a row that arrived late still counts as answered. */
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
): void {
  hits.push({ url: dest, ts: now, clientId: clientId ?? "", destination, traceId });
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
      " within " + (Math.round(verdict.spanMs / 100) / 10) + "s across client generations (#745)" + unPart,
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
): void {
  recordNavigationAt(dest, clientId, Date.now(), destination ?? "", traceId);
}

/* Test seam: reset the window between tests. */
export function navLoopResetForTests(): void {
  hits = [];
}
