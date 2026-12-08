import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import wasm from "vite-plugin-wasm";


function wasmGlueTestFallback(): Plugin {
  
  const glues = [
    { suffix: "rewriter_wasm/rewriter_wasm.js", real: "src/rewriter_wasm/rewriter_wasm.js", stub: "./src/rewriter_wasm_stub.ts" },
    { suffix: "seam_wasm/seam_wasm.js", real: "src/seam_wasm/seam_wasm.js", stub: "./src/seam_wasm_stub.ts" },
    { suffix: "adblock_wasm/adblock_wasm.js", real: "src/adblock_wasm/adblock_wasm.js", stub: "./src/adblock_wasm_stub.ts" },
    { suffix: "cookies_wasm/cookies_wasm.js", real: "src/cookies_wasm/cookies_wasm.js", stub: "./src/cookies_wasm_stub.ts" },
  ].map((g) => ({ ...g, stubPath: fileURLToPath(new URL(g.stub, import.meta.url)) }));
  return {
    name: "zl-wasm-glue-test-fallback",
    enforce: "pre",
    resolveId(id) {
      for (const g of glues) {
        if (!id.endsWith(g.suffix)) continue;
        if (existsSync(g.real)) return null;
        return g.stubPath;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [wasm(), ...(process.env.VITEST ? [wasmGlueTestFallback()] : [])],
  
  define: {
    __ZL_LISTS_ORIGIN__: JSON.stringify(process.env.VITE_ZL_LISTS_ORIGIN ?? "https://raw.githubusercontent.com"),
  },
  
  base: "./",
  build: {
    
    // src/engine.ts) and the two HTML entries. The three
    // page/worker-facing artifacts - bootstrap.js (injected as a
    // classic <script src>), worker-prelude.js (prepended to classic
    
    
    // build, so package.json builds them with esbuild after this
    // pass. They must keep their exact filenames: the rewriter
    // injects /bootstrap.js, the SW sibling-fetches worker-prelude.js
    // and finder.js. No hashed filenames anywhere.
    rollupOptions: {
      input: {
        main: "index.html",
        devtools: "devtools.html",
        guestHost: "guest-host.html",
        sw: "src/sw.ts",
        evalrw: "src/evalrw.ts",
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
