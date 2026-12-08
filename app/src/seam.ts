
import * as seamWasm from "./seam_wasm/seam_wasm.js";

export interface SeamWasm {
  planTranslation(raw: string, reportOnly: boolean): string;
  planEngineCsp(raw: string, docUrl: string): string;
  
  parseRulesKdl(body: string): string | null;
  parseSiteconfigKdl(body: string): string | null;
  redactSecrets(s: string): string;
  /** wasm-pack --target web async init. */
  default(path?: unknown): Promise<unknown>;
}

type Seam = Omit<SeamWasm, "default">;

let seam: Seam | null = null;
let seamInit: Promise<void> | null = null;


export function initSeamWasm(): Promise<void> {
  if (!seamInit) {
    seamInit = (async () => {
      const mod = seamWasm as unknown as SeamWasm;
      await mod.default(new URL("seam_wasm_bg.wasm", self.location.href));
      seam = mod;
    })();
  }
  return seamInit;
}


export function activeSeam(): Seam | null {
  return seam;
}
