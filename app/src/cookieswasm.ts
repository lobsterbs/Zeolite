
import * as cookiesWasm from "./cookies_wasm/cookies_wasm.js";

export interface CookiesWasmCore {
  /** Inject the public-suffix predicate (tldts stays TS-side). */
  setPsl(f: (domain: string) => boolean): void;
  
  storeBatch(ns: string, bucket: string, originUrl: string, headersJson: string, fromScript: boolean, now: number): string;
  
  matchRequest(ns: string, requestUrl: string, now: number): string;
  /** document.cookie oracle: matched cookies JSON in 5.4 order. */
  matchDocument(ns: string, pageUrl: string, now: number): string;
  /** The 6.1 sweep without protection; removed cookies JSON. */
  sweep(ns: string, now: number): string;
  /** Retire identities; returns how many cookies died. */
  removeIdentities(ns: string, idsJson: string): number;
  /** One namespace as [[bucketId, [cookie, ...]], ...] JSON. */
  exportNs(ns: string): string;
  /** Every namespace as { ns: entries } JSON. */
  exportAll(): string;
  
  replaceNs(ns: string, entriesJson: string): number;
  /** Session-import merge; { jars, cookies, conflicts } JSON. */
  mergeNs(ns: string, entriesJson: string, rule: string): string;
  /** Clear one namespace; { jars, cookies } JSON. */
  clearNs(ns: string): string;
  
  clearBucket(ns: string, bucket: string): number;
  
  clearScoped(ns: string, host: string): string;
  /** Teardown: drop every namespace (the PSL stays injected). */
  clearAll(): void;
  /** wasm-pack --target web async init. */
  default(path?: unknown): Promise<unknown>;
}

let glueInit: Promise<CookiesWasmCore> | null = null;


export function initCookiesWasmGlue(): Promise<CookiesWasmCore> {
  if (!glueInit) {
    glueInit = (async () => {
      const mod = cookiesWasm as unknown as CookiesWasmCore;
      await mod.default(new URL("cookies_wasm_bg.wasm", self.location.href));
      return mod;
    })();
  }
  return glueInit;
}
