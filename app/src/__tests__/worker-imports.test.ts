import { describe, expect, it, beforeEach } from "vitest";
import { decodePath, setScheme } from "../codec";
import {
  rewriteModuleWorkerImports,
  routeModuleSpecifier,
} from "../worker-imports";

const P = "/j/";
const W = "https://api.site/worker.js";
const E = "https://engine.host";

beforeEach(() => setScheme(P));
const BT = String.fromCharCode(96);

describe("routeModuleSpecifier", () => {
  it("routes absolute http(s) specifiers through the engine codec", () => {
    const out = routeModuleSpecifier(P, W, E, "https://cdn.other/lib.js");
    expect(out.startsWith(P)).toBe(true);
    expect(decodePath(out)).toBe("https://cdn.other/lib.js");
  });

  it("routes relative specifiers against the worker URL", () => {
    const out = routeModuleSpecifier(P, W, E, "./util.js");
    expect(decodePath(out)).toBe("https://api.site/util.js");
    expect(decodePath(routeModuleSpecifier(P, W, E, "/root.js"))).toBe("https://api.site/root.js");
  });

  it("passes bare, opaque, engine-local and already-routed specifiers through", () => {
    expect(routeModuleSpecifier(P, W, E, "react")).toBe("react");
    expect(routeModuleSpecifier(P, W, E, "data:text/javascript,hi")).toBe("data:text/javascript,hi");
    expect(routeModuleSpecifier(P, W, E, E + "/j/abc")).toBe(E + "/j/abc");
    expect(routeModuleSpecifier(P, W, E, "/j/abc")).toBe("/j/abc");
    expect(routeModuleSpecifier(P, W, E, "not a url")).toBe("not a url");
  });

});

describe("routeModuleSpecifier #554 bare resolver", () => {
  const map = (spec: string) =>
    spec === "react" ? "https://esm.sh/react@18" : null;

  it("routes a bare specifier the resolver maps, through the engine codec", () => {
    const out = routeModuleSpecifier(P, W, E, "react", map);
    expect(out.startsWith(P)).toBe(true);
    expect(decodePath(out)).toBe("https://esm.sh/react@18");
  });

  it("keeps a bare specifier verbatim on a resolver miss or absence", () => {
    expect(routeModuleSpecifier(P, W, E, "nope", map)).toBe("nope");
    expect(routeModuleSpecifier(P, W, E, "react")).toBe("react");
    expect(routeModuleSpecifier(P, W, E, "react", () => null)).toBe("react");
  });

  it("returns an engine-local mapped target verbatim", () => {
    expect(routeModuleSpecifier(P, W, E, "react", () => E + "/local.js")).toBe(E + "/local.js");
  });

  it("routes bare specifiers end to end in a worker body", () => {
    const src = 'import { h } from "react";\nexport { x } from "react-dom/client"';
    const out = rewriteModuleWorkerImports(P, W, E, src, (spec) =>
      spec === "react" ? "https://esm.sh/react" : spec === "react-dom/client" ? "https://esm.sh/react-dom/client" : null,
    );
    expect(decodePath(out.match(/from "([^"]+)"/)![1])).toBe("https://esm.sh/react");
    expect(decodePath(out.match(/export \{ x \} from "([^"]+)"/)![1])).toBe("https://esm.sh/react-dom/client");
  });
});

describe("rewriteModuleWorkerImports", () => {
  it("rewrites static import, side-effect import and export-from", () => {
    const src = [
      'import { a } from "./a.js";',
      'import "https://cdn.other/side.js";',
      'export { b } from "./b.js";',
    ].join("\n");
    const out = rewriteModuleWorkerImports(P, W, E, src);
    expect(decodePath(out.match(/from "([^"]+)"/)![1])).toBe("https://api.site/a.js");
    expect(decodePath(out.match(/import "([^"]+)"/)![1])).toBe("https://cdn.other/side.js");
    expect(decodePath(out.match(/export \{ b \} from "([^"]+)"/)![1])).toBe("https://api.site/b.js");
  });

  it("rewrites dynamic import() specifiers", () => {
    const out = rewriteModuleWorkerImports(P, W, E, 'const m = await import("./lazy.js");');
    expect(decodePath(out.match(/import\("([^"]+)"\)/)![1])).toBe("https://api.site/lazy.js");
  });

  it("leaves bare specifiers, import.meta and non-import code untouched", () => {
    const src = 'import x from "react";\nconst u = import.meta.url;\nconst s = "from \\"not-a-spec\\"";';
    expect(rewriteModuleWorkerImports(P, W, E, src)).toBe(src);
  });

  it("a '/' after an if/while/for/with header is a regex, not division", () => {
    /* The quote inside the regex must not open a string that swallows
       the real import after it. */
    for (const head of ["if (a)", "while (a)", "for (;;)", "with (a)"]) {
      const src = `${head} /'/.test(s); import x from "./dep.js"; f('z');`;
      const out = rewriteModuleWorkerImports(P, W, E, src);
      expect(out, head).not.toBe(src);
      expect(out, head).toContain("/'/.test(s); import x from");
    }
  });

  it("a '/' after an ordinary ')' or a .if( member call stays division", () => {
    const src = `x = (a + b) / 2; y = f(g) / 2; z = o.if(c) / 2; import q from "./q.js";`;
    const out = rewriteModuleWorkerImports(P, W, E, src);
    expect(out).toContain("(a + b) / 2; y = f(g) / 2; z = o.if(c) / 2;");
    expect(out).not.toBe(src);
  });

  it("a hostile template-substitution chain neither overflows the stack nor hides a later import", () => {
    const bomb = "import x from \"./a.js\";" + (BT + "${").repeat(100_000);
    expect(() => rewriteModuleWorkerImports(P, W, E, bomb)).not.toThrow();
    /* Legit nesting well under the cap still scans through. */
    const nested = `a = ${BT}x\${${BT}y\${${BT}z${BT}}${BT}}${BT}; import q from "./q.js";`;
    expect(rewriteModuleWorkerImports(P, W, E, nested)).not.toBe(nested);
  });

  it("#554 a classic worker body (no import heads) passes through verbatim", () => {
    /* The serve pass is mode-agnostic by contract: Chromium sends a
       module worker script fetch with mode "same-origin" and
       destination "worker", identical to a classic worker fetch, so
       both kinds share one pass. A classic body has no import
       heads, so the pass must be a verbatim no-op for it. */
    const src = "self.onmessage = (e) => postMessage(e.data * 2);";
    expect(rewriteModuleWorkerImports(P, W, E, src, () => "https://esm.sh/x")).toBe(src);
  });

  it("is a pure text pass: same input, same output", () => {
    const src = 'import { a } from "./a.js";\nexport * from "https://cdn.other/x.js";';
    expect(rewriteModuleWorkerImports(P, W, E, src)).toBe(rewriteModuleWorkerImports(P, W, E, src));
  });


  it("#124 does not bridge string literals: the Twitch stats-sdk patterns stay untouched", () => {
    const a = 'if(c){var w=f.length;this.emitTrace(t,"No matches from ".concat(w," payloads"))}';
    expect(rewriteModuleWorkerImports(P, W, E, a)).toBe(a);
    const b = 'this.emitTrace(e,"No matching criteria from ".concat(o.length," experiment payloads"))';
    expect(rewriteModuleWorkerImports(P, W, E, b)).toBe(b);
  });

  it("#124 leaves from/import heads inside strings, templates, comments and regexes untouched", () => {
    const t = "const t=" + BT + "docs from " + String.fromCharCode(34) + "site" + String.fromCharCode(34) + " end" + BT + ";";
    const cases = [
      'const s="see from " + x + " now";',
      t,
      '/* import "https://cdn.other/x.js" */',
      'const r=/from "https:\/\/x\/y"/;',
    ];
    for (const c of cases) {
      expect(rewriteModuleWorkerImports(P, W, E, c)).toBe(c);
    }
  });

  it("#124 property names from/import are not import heads", () => {
    const c = 'x.from = "https://a.example/y.js"; obj.import("u");';
    expect(rewriteModuleWorkerImports(P, W, E, c)).toBe(c);
  });

  it("#124 rewrites pretty multi-line imports and minified ones", () => {
    const pretty = "import {\n  a\n}\nfrom\n  \"./a.js\";";
    const out1 = rewriteModuleWorkerImports(P, W, E, pretty);
    expect(decodePath(out1.match(/from\n\s*"([^"]+)"/)![1])).toBe("https://api.site/a.js");
    const mini = 'import{a}from"./a.js";import"./b.js";const m=import("./c.js");';
    const out2 = rewriteModuleWorkerImports(P, W, E, mini);
    expect(decodePath(out2.match(/from"([^"]+)"/)![1])).toBe("https://api.site/a.js");
    expect(decodePath(out2.match(/import"([^"]+)"/)![1])).toBe("https://api.site/b.js");
    expect(decodePath(out2.match(/import\("([^"]+)"\)/)![1])).toBe("https://api.site/c.js");
  });

  it("#134 nested templates keep backtick parity: the import after still rewrites", () => {
    const src = "const a=" + BT + "x ${b?" + BT + "inner" + BT + ":c} y" + BT + ";const m=import(\"./lazy.js\");";
    const out = rewriteModuleWorkerImports(P, W, E, src);
    expect(decodePath(out.match(/import\("([^"]+)"\)/)![1])).toBe("https://api.site/lazy.js");
  });

  it("#134 the play2048 shape: a URL template before the import no longer swallows it", () => {
    const src =
      'o.map(e=>' + BT + '${e}' + BT + ').join("\\n");return' + BT + 'https://docs.google.com/${s}' + BT + '});' +
      'const Bg={en:()=>pt(()=>import("./index-BynxPbO3.js"),[])}';
    const out = rewriteModuleWorkerImports(P, W, E, src);
    expect(out).not.toContain('import("./index-BynxPbO3.js")');
    expect(decodePath(out.match(/import\("([^"]+)"\)/)![1])).toBe("https://api.site/index-BynxPbO3.js");
  });

  it("#134 quotes and comments inside ${ } substitutions keep parity", () => {
    const src = "const t=" + BT + "a ${JSON.stringify({k:\"v\"}) /* c */} b" + BT + ";import(\"./z.js\")";
    const out = rewriteModuleWorkerImports(P, W, E, src);
    expect(decodePath(out.match(/import\("([^"]+)"\)/)![1])).toBe("https://api.site/z.js");
  });

  it("follows the rotated prefix", () => {
    setScheme("/zl/");
    const out = rewriteModuleWorkerImports("/zl/", W, E, 'import "./a.js";');
    expect(out).toContain("/zl/");
    expect(decodePath(out.match(/"([^"]+)"/)![1])).toBe("https://api.site/a.js");
  });
});
