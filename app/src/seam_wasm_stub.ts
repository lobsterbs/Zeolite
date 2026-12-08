
function missing(): never {
  throw new Error(
    "zeolite: seam wasm glue is not generated in this environment " +
      "(build it with: wasm-pack build crates/seam-wasm --target web " +
      "--release --out-name seam_wasm, then copy " +
      "crates/seam-wasm/pkg/seam_wasm* into app/src/seam_wasm/).",
  );
}

export function planTranslation(): string {
  return missing();
}
export function planEngineCsp(): string {
  return missing();
}
export function parseRulesKdl(): string | null {
  return missing();
}
export function parseSiteconfigKdl(): string | null {
  return missing();
}
export function redactSecrets(): string {
  return missing();
}
export default function init(): Promise<never> {
  return missing();
}
