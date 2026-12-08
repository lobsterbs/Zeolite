import { describe, expect, it } from "vitest";
import { BRIDGE_SOURCE } from "../bridge";
import { LISTENER_SOURCE } from "../scripting";
import { PAGE_BRIDGE_SOURCE } from "../pagebridge";



function bridgeBody(cfg: unknown, auth: string): string {
  return BRIDGE_SOURCE + ")(" + JSON.stringify(cfg) + "," + JSON.stringify(auth) + ");";
}

describe("served extension sources parse", () => {
  it("bridge payload compiles in its invoked (cfg, auth) form", () => {
    const body = bridgeBody(
      {
        ext: "a".repeat(32),
        js: ["/zl-cs/" + "a".repeat(32) + "/cs.js"],
        css: [],
        runAt: "document_idle",
      },
      "channel-secret",
    );
    expect(() => new Function(body)).not.toThrow();
  });

  it("bridge keeps the strict-line newline as a two-character sequence", () => {
    
    expect(BRIDGE_SOURCE).toContain("'\"use strict\";\\n' + code");
  });

  it("bridge takes cfg and auth as arguments, never a global", () => {
    expect(BRIDGE_SOURCE.startsWith("(function (cfg, auth) {")).toBe(true);
    expect(BRIDGE_SOURCE).not.toContain("ZL_CS_CFG");
    expect(BRIDGE_SOURCE).toContain("auth: auth");
  });

  it("scripting listener compiles in its invoked (auth) form", () => {
    expect(LISTENER_SOURCE.startsWith("(function (auth) {")).toBe(true);
    expect(LISTENER_SOURCE).toContain("auth: auth");
    expect(() => new Function(LISTENER_SOURCE + ")(\"channel-secret\");")).not.toThrow();
  });

  it("extension-page bridge compiles with its cfg prefix", () => {
    const body =
      "var ZL_PAGE_CFG = " +
      JSON.stringify({ ext: "a".repeat(32), base: "/zl-ext/" + "a".repeat(32), calls: [] }) +
      ";\n" +
      PAGE_BRIDGE_SOURCE;
    expect(() => new Function(body)).not.toThrow();
  });
});
