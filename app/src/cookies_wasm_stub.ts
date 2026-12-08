
function missing(): never {
  throw new Error(
    "zeolite: cookies wasm glue is not generated in this environment " +
      "(build it with: wasm-pack build crates/cookies-wasm --target web " +
      "--release --out-name cookies_wasm, then copy " +
      "crates/cookies-wasm/pkg/cookies_wasm* into app/src/cookies_wasm/).",
  );
}

export function setPsl(): void {
  missing();
}
export function storeBatch(): string {
  return missing();
}
export function matchRequest(): string {
  return missing();
}
export function matchDocument(): string {
  return missing();
}
export function sweep(): string {
  return missing();
}
export function removeIdentities(): number {
  return missing();
}
export function exportNs(): string {
  return missing();
}
export function exportAll(): string {
  return missing();
}
export function replaceNs(): number {
  return missing();
}
export function mergeNs(): string {
  return missing();
}
export function clearNs(): string {
  return missing();
}
export function clearBucket(): number {
  return missing();
}
export function clearScoped(): string {
  return missing();
}
export function clearAll(): void {
  missing();
}
export default function init(_path?: unknown): Promise<never> {
  return missing();
}
