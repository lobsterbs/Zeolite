


export const STRICT_REFUSED: ReadonlySet<string> = new Set([
  "zl:domInspect",
  "zl:getNetLog",
  "zl:getDiag",
  "zl:exportDiagnostics",
  "zl:captchaTrace",
]);

let strict = false;

export function isStrictPrivacy(): boolean {
  return strict;
}

export function setStrictPrivacy(v: boolean): void {
  strict = v === true;
}

/** Tests only. */
export function privacyResetForTests(): void {
  strict = false;
}
