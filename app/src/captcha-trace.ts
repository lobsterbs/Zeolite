

import { DIAG, redactSecrets } from "./diag";

export type CaptchaProvider = "recaptcha" | "hcaptcha" | "turnstile" | "unknown";

export type CaptchaStage =
  | "BOOTSTRAP_SEEN"
  | "ASSET_LOAD"
  | "FRAME_HANDSHAKE"
  | "SUBMISSION"
  | "VERIFY_OUTCOME";


export type CaptchaOutcome = "200" | "403" | "429" | "other-status" | "transport-failure";

export interface CaptchaStageRecord {
  stage: CaptchaStage;
  ts: number;
  /** Response-shaped stages only; absent means not observed. */
  outcome?: CaptchaOutcome;
  
  transport?: string;
  /** Provider-relative ms from attempt start when known. */
  ms?: number;
  /** Redacted URL of the observed request/response. */
  url?: string;
  /** Fixed note from the call site (redacted). */
  note?: string;
  
  unknown?: boolean;
}

export interface CaptchaObservationBase {
  
  attemptId?: string;
  clientId?: string;
  url?: string;
  stage: CaptchaStage;
  note?: string;
  /** Test seam: wall-clock override (production uses Date.now). */
  ts?: number;
}

export interface CaptchaAttempt {
  attemptId: string;
  clientId?: string;
  provider: CaptchaProvider;
  startedAt: number;
  stages: CaptchaStageRecord[];
  
  closed: boolean;
}

export interface CaptchaTraceSnapshot {
  attempts: CaptchaAttempt[];
  /** Honest boundedness counters (adaptive-evidence precedent). */
  droppedAttempts: number;
  droppedStages: number;
}

const ATTEMPT_LIMIT = 64;
const STAGE_LIMIT = 16;

const MERGE_WINDOW_MS = 5 * 60 * 1000;


export function classifyProvider(url: string): CaptchaProvider {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "unknown";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "unknown";
  const h = u.hostname;
  
  if (
    (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net" || h === "www.gstatic.com") &&
    u.pathname.startsWith("/recaptcha/")
  ) {
    return "recaptcha";
  }
  if (h === "challenges.cloudflare.com") return "turnstile";
  if (h === "hcaptcha.com" || h === "newassets.hcaptcha.com") return "hcaptcha";
  return "unknown";
}


export function outcomeOf(status: number): CaptchaOutcome {
  if (status === 200) return "200";
  if (status === 403) return "403";
  if (status === 429) return "429";
  return "other-status";
}

export interface CaptchaObservation extends CaptchaObservationBase {
  outcome?: CaptchaOutcome;
  transport?: string;
  unknown?: boolean;
  
  provider?: CaptchaProvider;
}

class CaptchaTrace {
  private readonly attempts = new Map<string, CaptchaAttempt>();
  private droppedAttempts = 0;
  private droppedStages = 0;

  resetForTests(): void {
    this.attempts.clear();
    this.droppedAttempts = 0;
    this.droppedStages = 0;
  }

  
  observe(a: CaptchaObservation): string | null {
    const now = a.ts ?? Date.now();
    const provider = a.provider ?? (a.url ? classifyProvider(a.url) : "unknown");
    let att = this.findAttempt(a, provider, now);
    if (!att) {
      
      let id = a.attemptId;
      if (id === undefined || this.attempts.has(id)) id = DIAG.trace(a.clientId);
      att = { attemptId: id, clientId: a.clientId, provider, startedAt: now, stages: [], closed: false };
      this.attempts.set(id, att);
      if (this.attempts.size > ATTEMPT_LIMIT) {
        const first = this.attempts.keys().next();
        if (!first.done) this.attempts.delete(first.value);
        this.droppedAttempts++;
      }
    }
    const rec: CaptchaStageRecord = {
      stage: a.stage,
      ts: now,
      ...(a.outcome !== undefined ? { outcome: a.outcome } : {}),
      ...(a.transport !== undefined ? { transport: a.transport } : {}),
      ...(a.unknown === true ? { unknown: true } : {}),
      ...(att.stages.length > 0 ? { ms: Math.max(0, now - att.startedAt) } : {}),
      ...(a.url !== undefined ? { url: redactSecrets(a.url) } : {}),
      ...(a.note !== undefined ? { note: redactSecrets(a.note) } : {}),
    };
    att.stages.push(rec);
    if (att.stages.length > STAGE_LIMIT) {
      att.stages.shift();
      this.droppedStages++;
    }
    if (a.stage === "VERIFY_OUTCOME") att.closed = true;
    return att.attemptId;
  }

  
  markUnknown(a: CaptchaObservationBase): string | null {
    return this.observe({ ...a, unknown: true, note: a.note ?? "unknown" });
  }

  private findAttempt(a: CaptchaObservation, provider: CaptchaProvider, now: number): CaptchaAttempt | null {
    if (a.attemptId) {
      const att = this.attempts.get(a.attemptId);
      if (att && !att.closed && (att.provider === provider || provider === "unknown")) return att;
      
    }
    if (!a.clientId) return null;
    let best: CaptchaAttempt | null = null;
    for (const att of this.attempts.values()) {
      if (att.closed || att.clientId !== a.clientId) continue;
      if (att.provider !== provider && provider !== "unknown" && att.provider !== "unknown") continue;
      if (now - att.stages[att.stages.length - 1]!.ts > MERGE_WINDOW_MS) continue;
      if (!best || att.startedAt > best.startedAt) best = att;
    }
    return best;
  }

  
  snapshot(): CaptchaTraceSnapshot {
    return {
      attempts: [...this.attempts.values()].map((att) => ({
        attemptId: att.attemptId,
        ...(att.clientId !== undefined ? { clientId: att.clientId } : {}),
        provider: att.provider,
        startedAt: att.startedAt,
        closed: att.closed,
        stages: att.stages.map((s) => ({ ...s })),
      })),
      droppedAttempts: this.droppedAttempts,
      droppedStages: this.droppedStages,
    };
  }
}

export const CAPTCHA_TRACE = new CaptchaTrace();
