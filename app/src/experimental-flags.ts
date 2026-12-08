
export const EXPERIMENTAL_FLAGS = [
  "adaptiveTransit", "hybridLocation", "cspTranslation",
] as const;
export type ExperimentalFlag = typeof EXPERIMENTAL_FLAGS[number];
export type ExperimentalChoices = Record<ExperimentalFlag, boolean>;

const defaults = (): ExperimentalChoices => ({
  adaptiveTransit: false,
  hybridLocation: true,
  cspTranslation: false,
});
let requested = defaults();


export function experimentalEnabled(key: ExperimentalFlag): boolean {
  return requested[key] === true;
}


export function experimentalSnapshot() {
  return {
    requested: { ...requested },
    effective: {
      adaptiveTransit: false,
      hybridLocation: requested.hybridLocation,
      cspTranslation: requested.cspTranslation,
    },
    status: {
      adaptiveTransit: requested.adaptiveTransit ? "shadow-only" : "disabled",
      hybridLocation: requested.hybridLocation ? "enabled" : "disabled",
      cspTranslation: requested.cspTranslation ? "deny-only+engine-source-lists" : "disabled",
    } as const,
  };
}


export function selectExperimental(input: unknown): { ok: boolean; error?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.getPrototypeOf(input) !== Object.prototype) {
    return { ok: false, error: "experimental flags must be a plain boolean object" };
  }
  const o = input as Record<string, unknown>;
  const allowed: ReadonlySet<string> = new Set(EXPERIMENTAL_FLAGS);
  if (Object.keys(o).some(k => !allowed.has(k) || typeof o[k] !== "boolean")) {
    return { ok: false, error: "unknown or non-boolean experimental flag" };
  }
  const next = { ...requested };
  for (const k of EXPERIMENTAL_FLAGS) {
    if (Object.prototype.hasOwnProperty.call(o, k)) next[k] = o[k] as boolean;
  }
  requested = next;
  return { ok: true };
}

/** Test helper only. */
export function resetExperimentalForTests(): void { requested = defaults(); }
