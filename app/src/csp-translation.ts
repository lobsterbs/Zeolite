

export type CspUnsupportedReason =
  | "oversize" | "invalid-syntax" | "duplicate-directive"
  | "unsupported-directive" | "unsupported-source"
  | "report-only";

export type CspTranslationPlan =
  | { kind: "candidate"; policy: string; directives: readonly string[] }
  | { kind: "unsupported"; reason: CspUnsupportedReason };



const DENY_ONLY = new Set(["object-src", "base-uri", "form-action", "worker-src", "frame-src", "child-src"]);
const MAX_POLICY_BYTES = 8192;
const MAX_DIRECTIVES = 64;

import { activeSeam } from "./seam";

export function planCspTranslation(
  raw: string,
  options: { reportOnly?: boolean } = {},
): CspTranslationPlan {
  const w = activeSeam();
  if (w) {
    try {
      return JSON.parse(w.planTranslation(raw, !!options.reportOnly)) as CspTranslationPlan;
    } catch {
      
    }
  }
  if (options.reportOnly) return { kind: "unsupported", reason: "report-only" };
  if (new TextEncoder().encode(raw).length > MAX_POLICY_BYTES)
    return { kind: "unsupported", reason: "oversize" };
  
  if (!raw.trim() || /[\x00-\x1f\x7f,]/.test(raw))
    return { kind: "unsupported", reason: "invalid-syntax" };

  const parts = raw.split(";");
  if (parts.length > MAX_DIRECTIVES + 1)
    return { kind: "unsupported", reason: "oversize" };
  const seen = new Set<string>();
  const emitted: string[] = [];
  for (const part of parts) {
    const directive = part.trim();
    if (!directive) continue; // ordinary trailing semicolon
    const tokens = directive.split(/\s+/);
    const name = tokens[0].toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name))
      return { kind: "unsupported", reason: "invalid-syntax" };
    if (seen.has(name)) return { kind: "unsupported", reason: "duplicate-directive" };
    seen.add(name);
    if (!DENY_ONLY.has(name))
      return { kind: "unsupported", reason: "unsupported-directive" };
    
    if (tokens.length !== 2 || tokens[1].toLowerCase() !== "'none'")
      return { kind: "unsupported", reason: "unsupported-source" };
    emitted.push(name + " 'none'");
  }
  if (!emitted.length) return { kind: "unsupported", reason: "invalid-syntax" };
  return { kind: "candidate", policy: emitted.join("; "), directives: emitted.map(v => v.split(" ")[0]) };
}


export function planCspHeaders(headers: { get(name: string): string | null }): {
  enforcing: CspTranslationPlan | null;
  reportOnly: CspTranslationPlan | null;
} {
  const enforce = headers.get("content-security-policy");
  const report = headers.get("content-security-policy-report-only");
  return {
    enforcing: enforce === null ? null : planCspTranslation(enforce),
    reportOnly: report === null ? null : planCspTranslation(report, { reportOnly: true }),
  };
}


export function applyExperimentalCsp(
  downstream: Headers,
  upstream: { get(name: string): string | null },
  contentType: string,
  isDocument: boolean,
): boolean {
  if (!isDocument || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(contentType.trim()))
    return false;
  const raw = upstream.get("content-security-policy");
  if (!raw) return false;
  const plan = planCspTranslation(raw);
  if (plan.kind !== "candidate") {
    downstream.set("x-zl-csp", "unsupported " + plan.reason);
    return false;
  }
  downstream.set("content-security-policy", plan.policy);
  downstream.set("x-zl-csp", "enforced " + plan.directives.join(","));
  
  downstream.delete("content-security-policy-report-only");
  return true;
}
