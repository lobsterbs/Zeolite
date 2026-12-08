import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor } from "../siteconfig";

/* #812: the x.com passkey hook. The script runs against a fake
   navigator.credentials so the swap rules are pinned without a
   browser; a real-Chromium run of the same script is in the PR notes. */

const SRC = readFileSync(join(__dirname, "../../public/hooks/x-passkey.js"), "utf8");

function rig(impl: (kind: string, opts: unknown) => unknown) {
  class CredentialsContainer {
    get(o?: unknown) { return impl("get", o); }
    create(o?: unknown) { return impl("create", o); }
  }
  const nav = { credentials: new CredentialsContainer() };
  new Function("navigator", SRC)(nav);
  return nav.credentials;
}
const fail = (name: string) => () => Promise.reject(new DOMException("native " + name, name));

describe("x.com passkey hook", () => {
  it("turns a publicKey SecurityError into NotAllowedError for get and create", async () => {
    const c = rig(fail("SecurityError"));
    for (const e of [c.get({ publicKey: {} }), c.create({ publicKey: {} })]) {
      await expect(e).rejects.toMatchObject({ name: "NotAllowedError" });
    }
  });
  it("leaves other errors, successes and non-publicKey requests alone", async () => {
    await expect(rig(fail("AbortError")).get({ publicKey: {} })).rejects.toMatchObject({ name: "AbortError" });
    await expect(rig(fail("NotAllowedError")).get({ publicKey: {} })).rejects.toMatchObject({ message: "native NotAllowedError" });
    await expect(rig(fail("SecurityError")).get({ password: true })).rejects.toMatchObject({ name: "SecurityError" });
    expect(await rig(() => Promise.resolve("cred")).get({ publicKey: {} })).toBe("cred");
    expect(() => rig(() => { throw new TypeError("sync"); }).get({ publicKey: {} })).toThrow("sync");
  });
  it("keeps the method descriptor shape and never throws without WebAuthn", () => {
    class C { get() { return null; } create() { return null; } }
    const nav = { credentials: new C() };
    const before = Object.getOwnPropertyDescriptor(C.prototype, "get")!;
    new Function("navigator", SRC)(nav);
    const after = Object.getOwnPropertyDescriptor(C.prototype, "get")!;
    expect([after.writable, after.enumerable, after.configurable]).toEqual([before.writable, before.enumerable, before.configurable]);
    expect(nav.credentials.get.length).toBe(0);
    expect(() => new Function("navigator", SRC)({})).not.toThrow();
  });
  it("is armed on x.com in the shipped siteconfig and the file ships in public/", () => {
    const rules = rulesFromNodes(parseKdl(readFileSync(join(__dirname, "../../public/siteconfig.kdl"), "utf8")));
    expect(ruleFor(rules, "https://x.com/i/flow/login").inject).toEqual(["/hooks/x-passkey.js"]);
    expect(ruleFor(rules, "https://example.com/").inject ?? []).toEqual([]);
  });
});
