/* #809: challenge-loop detector. A Cloudflare managed challenge whose
   Turnstile sitekey is bound to the challenged host can never complete
   on the engine origin (Turnstile rejects the registration with error
   600010), so the challenge orchestrator restarts the wall forever:
   the pane loads, spins, reloads, with no captcha and no error. Like
   the #745 navigation-loop detector, this keeps a sliding window of
   verbatim challenge serves ACROSS generations and, once one host
   repeats enough inside the window, emits ONE CHALLENGE warning row
   per host per window scoped to the CURRENT serve's client (the
   minted trace carries the client id, so the row lands in the live
   document's scoped export). Detection only: the engine never solves
   or bypasses a challenge. */
import { DIAG } from "./diag";

export const CHALLENGE_LOOP_WINDOW_MS = 60_000;
export const CHALLENGE_LOOP_THRESHOLD = 3;
const CHALLENGE_LOOP_CAP = 64;

export type ChallengeProvider = "turnstile" | "hcaptcha" | "recaptcha" | "unknown";

export interface ChallengeServe {
  host: string;
  ts: number;
}

let serves: ChallengeServe[] = [];
const lastWarn = new Map<string, number>();

/** Pure verdict: how many serves for host are inside the window at now. */
export function challengeLoopVerdict(
  windowServes: ChallengeServe[],
  host: string,
  now: number,
): { count: number; spanMs: number } | null {
  const same = windowServes.filter((s) => s.host === host && now - s.ts <= CHALLENGE_LOOP_WINDOW_MS);
  if (same.length < CHALLENGE_LOOP_THRESHOLD) return null;
  return { count: same.length, spanMs: now - same[0].ts };
}

export function recordChallengeServeAt(
  host: string,
  clientId: string | undefined,
  provider: ChallengeProvider,
  now: number,
): void {
  if (!host) return;
  serves.push({ host, ts: now });
  while (serves.length > 0 && now - serves[0].ts > CHALLENGE_LOOP_WINDOW_MS) serves.shift();
  if (serves.length > CHALLENGE_LOOP_CAP) serves = serves.slice(-CHALLENGE_LOOP_CAP);
  const verdict = challengeLoopVerdict(serves, host, now);
  if (!verdict || !clientId) return;
  /* One row per host per window: a looping wall serves every few
     seconds and would otherwise flood the ring. */
  const last = lastWarn.get(host);
  if (last !== undefined && now - last <= CHALLENGE_LOOP_WINDOW_MS) return;
  lastWarn.set(host, now);
  if (lastWarn.size > CHALLENGE_LOOP_CAP) {
    const oldest = lastWarn.keys().next().value;
    if (oldest !== undefined) lastWarn.delete(oldest);
  }
  const providerPart =
    provider === "turnstile"
      ? "; the Turnstile sitekey is bound to " + host + ", so the widget cannot complete on the engine origin (registration error 600010) - open the site directly to pass the wall"
      : "";
  const trace = DIAG.trace(clientId);
  DIAG.emit({
    traceId: trace,
    requestId: trace,
    category: "CHALLENGE",
    severity: "warning",
    stage: "CHALLENGE_LOOP",
    message:
      "challenge loop: " + verdict.count + " security-check serves for " + host +
      " within " + (Math.round(verdict.spanMs / 100) / 10) + "s (#809)" + providerPart,
    technicalReason:
      "the challenge document restarts itself when its widget cannot produce a token; each serve mints a new trace, so this row is scoped to the current client on purpose",
  });
}

export function recordChallengeServe(
  host: string,
  clientId: string | undefined,
  provider: ChallengeProvider,
): void {
  recordChallengeServeAt(host, clientId, provider, Date.now());
}

/* Test seam: reset the window between tests. */
export function challengeLoopResetForTests(): void {
  serves = [];
  lastWarn.clear();
}
