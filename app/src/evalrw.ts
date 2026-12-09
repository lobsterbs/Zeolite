import init, { rewriteGlobals, rewriteGlobalsFrame, rewriteGlobalsSentinel } from "./rewriter_wasm/rewriter_wasm.js";

init().then(
  () => {

    const g = globalThis as unknown as Record<string, unknown>;
    const realmFrame = (): boolean => {
      try {
        const t = g.top;
        return t !== undefined && g !== t;
      } catch {
        return false;
      }
    };
    const realmSentinel = (): boolean => {
      try {
        return g.__zlAnc !== undefined;
      } catch {
        return false;
      }
    };
    const rg = (js: unknown, frame?: boolean, sentinel?: boolean): unknown => {
      let src: string;
      if (typeof js === "string") {
        src = js;
      } else {
        let isScript = false;
        try {
          const tt = g.trustedTypes as
            | { isScript?: (v: unknown) => boolean }
            | undefined;
          isScript = typeof tt?.isScript === "function" && tt.isScript(js);
        } catch {
        }
        if (!isScript) return js;
        try {
          src = String(js);
        } catch {
          return js;
        }
      }
      try {
        return sentinel ?? realmSentinel()
          ? rewriteGlobalsSentinel(src)
          : frame ?? realmFrame()
            ? rewriteGlobalsFrame(src)
            : rewriteGlobals(src);
      } catch {
        return js;
      }
    };
    try {

      Object.defineProperty(globalThis, "__zlRG", {
        value: rg,
        configurable: true,
        enumerable: false,
      });
    } catch {
    }
  },
  () => {

  },
);
