

function missing(): never {
  throw new Error(
    "zeolite: rewriter wasm glue is not generated in this environment " +
      "(build it with: wasm-pack build crates/rewriter --target web --release " +
      "--out-name rewriter_wasm, then copy crates/rewriter/pkg/rewriter_wasm* " +
      "into app/src/rewriter_wasm/). The test resolver substituted the " +
      "throwing stub; wasm-dependent tests skip on this flag.",
  );
}

export class JsRewriter {
  constructor() {
    missing();
  }
}

export class JsCssRewriter {
  constructor() {
    missing();
  }
}

export function rewriteCss(): string {
  return missing();
}

export function rewriteJsBody(): string {
  return missing();
}

export function hasOriginPinningRegex(): boolean {
  return missing();
}

export function globalsStats(): string {
  return missing();
}


export default function init(): Promise<undefined> {
  (globalThis as { __ZL_WASM_STUB__?: boolean }).__ZL_WASM_STUB__ = true;
  return Promise.resolve(undefined);
}
