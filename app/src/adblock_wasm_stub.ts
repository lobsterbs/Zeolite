
function missing(): never {
  throw new Error(
    "zeolite: adblock wasm glue is not generated in this environment " +
      "(build it with: wasm-pack build crates/adblock --target web " +
      "--release --out-name adblock_wasm, then copy " +
      "crates/adblock/pkg/adblock_wasm* into app/src/adblock_wasm/).",
  );
}
export class WasmAdblock {
  constructor(_listsJson: string) {
    missing();
  }
}
export default function init(_path?: unknown): Promise<never> {
  return missing();
}
