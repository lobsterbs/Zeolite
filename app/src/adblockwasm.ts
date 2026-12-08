
import * as adblockWasm from "./adblock_wasm/adblock_wasm.js";

export interface WasmAdblockLike {
  /** JSON NetworkDecision, or null on an unparsable URL. */
  check_network(url: string, source: string, cpt: string, method: string): string | null;
  /** JSON CosmeticDecision for the page URL. */
  cosmetic(url: string): string;
  /** Generic class/id hide rules for pages without generichide. */
  hidden_css(url: string, classes_json: string, ids_json: string): string;
  /** Non-comment, non-header rule count (the #500 floor input). */
  input_rules(): number;
  
  canary_blocks(): boolean;
}
export interface AdblockWasmGlue {
  WasmAdblock: new (listsJson: string) => WasmAdblockLike;
  /** wasm-pack --target web async init. */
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
