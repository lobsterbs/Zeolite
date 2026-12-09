import * as adblockWasm from "./adblock_wasm/adblock_wasm.js";

export interface WasmAdblockLike {
  check_network(url: string, source: string, cpt: string, method: string): string | null;
  cosmetic(url: string): string;
  hidden_css(url: string, classes_json: string, ids_json: string): string;
  input_rules(): number;

  canary_blocks(): boolean;
}
export interface AdblockWasmGlue {
  WasmAdblock: new (listsJson: string) => WasmAdblockLike;
  default(path?: unknown): Promise<unknown>;
}
let glueInit: Promise<AdblockWasmGlue> | null = null;

export function initAdblockWasm(): Promise<AdblockWasmGlue> {
  if (!glueInit) {
    glueInit = (async () => {
      const mod = adblockWasm as unknown as AdblockWasmGlue;
      await mod.default(new URL("adblock_wasm_bg.wasm", self.location.href));
      return mod;
    })();
  }
  return glueInit;
}
