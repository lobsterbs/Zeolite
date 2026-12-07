import { beforeEach, describe, expect, it } from "vitest";
import { compilePolicy, policyMatch, behaviorMatch, transportMatch, loadPolicy, policyResetForTests } from "../policy";
import shippedPolicy from "../../public/policy.kdl?raw";

/* KDL nodes terminate at newlines, so every rule child sits on its
   own line (single-line rules would absorb later children as args). */
const K = `rule "r1" {
  match host="example.com"
  types "script"
  route "rewrite"
}`;

describe("compilePolicy", () => {
  it("parses a minimal rule", () => {
    const p = compilePolicy(K);
    expect(p.rules).toHaveLength(1);
    expect(p.rules[0]).toMatchObject({ id: "r1", priority: 0, host: "example.com", path: null, reason: null });
    expect(p.rules[0].types).toEqual(new Set(["script"]));
  });

  it("takes priority, path and reason", () => {
    const p = compilePolicy(`rule "r" priority=7 {
  match host="x.example" path="/a/"
  route "rewrite"
  reason "why"
}`);
    expect(p.rules[0]).toMatchObject({ id: "r", priority: 7, host: "x.example", path: "/a/", reason: "why" });
  });

  it("rejects unknown top-level nodes", () => {
    expect(() => compilePolicy('block "x"')).toThrow(/unexpected node/);
  });

  it("rejects unknown or missing routes", () => {
    expect(() => compilePolicy('rule "r" { route "banana" }')).toThrow(/route must be/);
    expect(() => compilePolicy('rule "r" { }')).toThrow(/route must be/);
  });

  /* #138: route "native" demotes the JS literal pass for proven hosts. */
  it("parses route native", () => {
    const p = compilePolicy('rule "r" priority=2 { route "native" }');
    expect(p.rules[0]).toMatchObject({ id: "r", priority: 2, route: "native" });
  });

  /* #137: route "relay" moves the fetch onto the embedder's stack. */
  it("parses route relay", () => {
    const p = compilePolicy('rule "r" priority=2 { route "relay" }');
    expect(p.rules[0]).toMatchObject({ id: "r", priority: 2, route: "relay" });
  });

  /* #168: route "wisp" rides the engine's own wisp transport through
     the public endpoint the embedder announces. */
  it("parses route wisp", () => {
    const p = compilePolicy('rule "r" priority=2 { route "wisp" }');
    expect(p.rules[0]).toMatchObject({ id: "r", priority: 2, route: "wisp" });
  });

  it("rejects duplicate ids", () => {
    expect(() =>
      compilePolicy(`rule "r" { route "rewrite" }
rule "r" { route "rewrite" }`)).toThrow(/duplicate rule id/);
  });

  it("rejects bad ids, props, children and types", () => {
    expect(() => compilePolicy('rule 5 { route "rewrite" }')).toThrow(/string id/);
    expect(() => compilePolicy('rule "r" weight=3 { route "rewrite" }')).toThrow(/unexpected property/);
    expect(() => compilePolicy('rule "r" { nope 1 route "rewrite" }')).toThrow(/unexpected node/);
    expect(() => compilePolicy('rule "r" { types "nonsense" route "rewrite" }')).toThrow(/unknown resource type/);
    expect(() => compilePolicy('rule "r" { match port="80" route "rewrite" }')).toThrow(/match allows only/);
  });

  it("rejects malformed kdl with the parser line number", () => {
    expect(() => compilePolicy('rule "r" { route ')).toThrow(/line 1/);
  });

  it("empty and comment-only files compile to no rules", () => {
    expect(compilePolicy("").rules).toEqual([]);
    expect(compilePolicy("// nothing").rules).toEqual([]);
  });
});

describe("policyMatch", () => {
  it("matches a trailing-dot host spelling (#621)", () => {
    const d = compilePolicy('rule "dot" {\n  match host="example.com"\n  route "rewrite"\n}');
    expect(policyMatch(d, "https://example.com./x.js", "script")).toMatchObject({ id: "dot" });
    expect(policyMatch(d, "https://sub.example.com./x.js", "script")).toMatchObject({ id: "dot" });
    expect(policyMatch(d, "https://other.example/x.js", "script")).toBeNull();
  });
  const p = compilePolicy(`rule "low" priority=1 {
  match host="example.com"
  route "rewrite"
}
rule "high" priority=10 {
  match host="example.com" path="/app/"
  route "rewrite"
}
rule "tie-a" priority=5 {
  match host="example.com"
  types "script"
  route "rewrite"
}
rule "tie-b" priority=5 {
  match host="cdn.example.com"
  route "rewrite"
}`);

  it("highest priority wins", () => {
    expect(policyMatch(p, "https://example.com/app/x", "document")?.id).toBe("high");
  });

  it("path prefix gates the match", () => {
    expect(policyMatch(p, "https://example.com/other", "document")?.id).toBe("low");
  });

  it("host suffix matches subdomains only", () => {
    expect(policyMatch(p, "https://sub.example.com/a", "document")?.id).toBe("low");
    expect(policyMatch(p, "https://notexample.com/a", "document")).toBeNull();
  });

  it("equal priority: the later rule wins", () => {
    expect(policyMatch(p, "https://cdn.example.com/x", "fetch")?.id).toBe("tie-b");
  });

  it("type filter gates the match", () => {
    const t = compilePolicy(`rule "only-script" {
  match host="example.com"
  types "script"
  route "rewrite"
}`);
    expect(policyMatch(t, "https://example.com/x.js", "script")?.id).toBe("only-script");
    expect(policyMatch(t, "https://example.com/x.png", "image")).toBeNull();
  });

  it("no rules means no match (default behavior)", () => {
    expect(policyMatch({ rules: [] }, "https://example.com/", "document")).toBeNull();
  });

  it("bad urls never match", () => {
    expect(policyMatch(p, "not a url", "document")).toBeNull();
  });

  /* #154: behavior rules (native/rewrite) must not capture the wire. */
  it("transportMatch skips behavior rules and falls to the transport rule", () => {
    const tp = compilePolicy(`rule "default-relay" {
  route "relay"
}
rule "gapi-native" priority=10 {
  match host="apis.google.com"
  types "script"
  route "native"
}`);
    expect(policyMatch(tp, "https://apis.google.com/js/client.js", "script")?.id).toBe("gapi-native");
    expect(transportMatch(tp, "https://apis.google.com/js/client.js", "script")?.id).toBe("default-relay");
  });

  it("transportMatch keeps a host transport rule winning", () => {
    const tw = compilePolicy(`rule "default-relay" {
  route "relay"
}
rule "brave-wisp" {
  match host="search.brave.com"
  route "wisp"
}`);
    expect(transportMatch(tw, "https://search.brave.com/s?q=1", "fetch")?.id).toBe("brave-wisp");
    expect(transportMatch(tw, "https://example.com/", "fetch")?.id).toBe("default-relay");
  });

  it("transportMatch returns null when only behavior rules exist", () => {
    const tr = compilePolicy(`rule "r" {
  match host="example.com"
  types "script"
  route "rewrite"
}`);
    expect(transportMatch(tr, "https://example.com/x.js", "script")).toBeNull();
    expect(policyMatch(tr, "https://example.com/x.js", "script")?.id).toBe("r");
  });

  it("transportMatch empty policy means no transport", () => {
    expect(transportMatch({ rules: [] }, "https://example.com/", "document")).toBeNull();
  });
});

describe("loadPolicy", () => {
  beforeEach(() => policyResetForTests());

  it("missing file means empty policy", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response("nf", { status: 404 })) as typeof fetch;
    expect((await loadPolicy()).rules).toEqual([]);
    globalThis.fetch = orig;
  });

  it("malformed file means empty policy", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('rule "x" { route "banana" }', { status: 200 })) as typeof fetch;
    expect((await loadPolicy()).rules).toEqual([]);
    globalThis.fetch = orig;
  });

  it("retries after a 5xx, but keeps a 404 memoized", async () => {
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1 ? new Response("down", { status: 503 }) : new Response(K, { status: 200 });
    }) as typeof fetch;
    expect((await loadPolicy()).rules).toEqual([]);
    expect((await loadPolicy()).rules).toHaveLength(1);
    expect(calls).toBe(2);
    globalThis.fetch = orig;
  });

  it("loads and memoizes a valid file", async () => {
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(K, { status: 200 });
    }) as typeof fetch;
    const p = await loadPolicy();
    await loadPolicy();
    expect(p.rules).toHaveLength(1);
    expect(calls).toBe(1);
    globalThis.fetch = orig;
  });
});
/* The shipped app/public/policy.kdl is production data served to the
   SW at engine origin. Gate it in CI: an unparseable edit would fall
   back to defaults and silently drop every relay host. */
describe("shipped policy.kdl", () => {
  const p = compilePolicy(shippedPolicy);

  it("compiles with rules", () => {
    expect(p.rules.length).toBeGreaterThan(0);
  });

  it("relays the #137 ddg host", () => {
    expect(policyMatch(p, "https://duckduckgo.com/", "document")).toMatchObject({ route: "relay" });
    expect(policyMatch(p, "https://html.duckduckgo.com/html/", "document")).toMatchObject({ route: "relay" });
  });

  it("relays the #149 blocked hosts (wasm TLS/h2 shapes rejected upstream)", () => {
    for (const host of [
      "cbc.ca", "www.cbc.ca", "united.com", "www.united.com",
      "opentable.com", "acer.com", "slither.io", "delta.com",
    ]) {
      expect(policyMatch(p, "https://" + host + "/", "document"), host).toMatchObject({ route: "relay" });
    }
  });

  /* #168: brave search's bot wall refuses the relay transport class
     and accepts the engine's wasm wisp ClientHello, so the shipped
     file routes it wisp - the inverse of the #149 set above. */
  it("routes brave search wisp (the #168 inverse set)", () => {
    expect(policyMatch(p, "https://search.brave.com/search?q=x", "document")).toMatchObject({ id: "brave-wisp", route: "wisp" });
    expect(policyMatch(p, "https://search.brave.com/api/suggest?q=x", "fetch")).toMatchObject({ id: "brave-wisp", route: "wisp" });
  });

  /* #808: fetch-destination JS on browserbench.org demotes native so
     eval'd benchmark bundles keep their exact bytes; script-src on
     the same host keeps the full literal pass. */
  it("demotes fetch-destination JS on browserbench.org native (#808)", () => {
    expect(behaviorMatch(p, "https://browserbench.org/JetStream3.0/web-ssr/dist/bundle.min.js", "fetch")).toMatchObject({ id: "browserbench-fetch-native", route: "native" });
    expect(behaviorMatch(p, "https://browserbench.org/JetStream3.0/JetStreamDriver.js", "script")?.id ?? null).not.toBe("browserbench-fetch-native");
    expect(behaviorMatch(p, "https://example.com/app.js", "fetch")?.id ?? null).not.toBe("browserbench-fetch-native");
  });

  /* 2026-11-22 epoxy switch: the wave-17 match-less default-relay is
     deleted from the shipped file (the LB deployments announce a
     public wisp endpoint now). Unrouted hosts take the engine's
     default path with NO rule matching - a shipped catch-all here
     would silently own every host again. */
  it("leaves unrouted hosts to the default transport (no shipped catch-all)", () => {
    for (const host of ["example.com", "slither.com", "wikipedia.org"]) {
      expect(policyMatch(p, "https://" + host + "/", "document"), host).toBeNull();
    }
    expect(transportMatch(p, "https://example.com/x.js", "script")).toBeNull();
  });
});

