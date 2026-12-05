import { describe, expect, it, beforeEach } from "vitest";
import { recordScriptUrl, recoverFlagSurgeryScript, resetAssetBases } from "../assetbases";

const TOKEN_A = "Afv31r0ruEftvxJMTKOfNJ2ST8bhMH9Qnd3lVcyPNJa1tlQfpAMQcw";
const TOKEN_B = "Bfv31r0ruEftvxJMTKOfNJ2ST8bhMH9Qnd3lVcyPNJa1tlQfpAMQcw";
const observed = "https://www.google.com/" + TOKEN_A +
  "/_/mss/search-next/_/js/k=search-next.aim.en_US.DrEvmsWGmck.2019.O/ck=search-next.aim.gHrEy2CO0Sc.L.B1.O/exm=AIvLTe/ed=1/cb=loaded_g_0/m=oldModule";
const target = "https://www.google.com/" + TOKEN_B +
  "/_/mss/search-next/_/js/k=search-next.aim.en_US.DrEvmsWGmck.2019.O/ck=search-next.aim.gHrEy2CO0Sc.L.B1.O/exm=Q2wZ/ed=1/cb=loaded_g_0/m=newModule?hl=en";

const js = () => new Response("window.moduleLoaded=true;", {
  status: 200,
  headers: { "content-type": "application/javascript" },
});

describe("Google AI Mode mss module recovery", () => {
  beforeEach(() => resetAssetBases());

  it("reuses only the observed token base for the same mss app namespace", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", observed);
    const seen: string[] = [];
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { seen.push(url); return js(); },
      "mss-recovery",
    );

    expect(rec?.url).toBe(
      "https://www.google.com/" + TOKEN_A +
      "/_/mss/search-next/_/js/k=search-next.aim.en_US.DrEvmsWGmck.2019.O/ck=search-next.aim.gHrEy2CO0Sc.L.B1.O/exm=Q2wZ/ed=1/cb=loaded_g_0/m=newModule?hl=en",
    );
    expect(seen).toEqual([rec?.url]);
    expect(rec?.url).not.toContain(TOKEN_B);
  });

  it("deduplicates loader retries but still tries a different module URL", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", observed);
    const firstSeen: string[] = [];
    const first = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { firstSeen.push(url); return new Response("missing", { status: 404 }); },
    );
    expect(first).toBeNull();
    expect(firstSeen).toHaveLength(1);

    const duplicate = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { throw new Error("duplicate target should not fetch: " + url); },
    );
    expect(duplicate).toBeNull();

    const secondTarget = target.replace("m=newModule", "m=anotherModule");
    const secondSeen: string[] = [];
    const second = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      secondTarget,
      new Headers(),
      async (url) => { secondSeen.push(url); return js(); },
    );
    expect(second?.url).toContain("/m=anotherModule?hl=en");
    expect(secondSeen).toHaveLength(1);
  });

  it("does not spend a target's retry opportunity before a matching base is observed", async () => {
    const attempts: string[] = [];
    const early = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { attempts.push(url); return js(); },
    );
    expect(early).toBeNull();
    expect(attempts).toHaveLength(0);

    recordScriptUrl("https://www.google.com/search?q=ai", observed);
    const later = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { attempts.push(url); return js(); },
    );
    expect(later?.url).toContain("/_/mss/search-next/_/js/");
    expect(attempts).toHaveLength(1);
  });

  it("does not reuse a base from another app namespace or origin", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", observed);
    const otherApp = target.replace("/mss/search-next/", "/mss/search/");
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      otherApp,
      new Headers(),
      async () => { throw new Error("mismatched app must not fetch"); },
    );
    expect(rec).toBeNull();
  });
});

/* #710 bridge: live AI Mode capture 2026-12-03 (Xylene pin 253 fixup):
   every token-form search-next module fetch 404s upstream (the session
   refusal convicted in #710) while the gstatic spine the page itself
   loaded serves the same modules context-free with the identical k=
   version key (wire-proven by direct fetch from the engine egress). */
const GSTATIC_SPINE =
  "https://www.gstatic.com/_/mss/search-next/_/js/k=search-next.aim.en_US.DrEvmsWGmck.2019.O/ck=search-next.aim.gHrEy2CO0Sc.L.B1.O/exm=AIvLTe/ed=1/cb=loaded_g_0/m=b,dpf";
const GSTATIC_BRIDGED =
  "https://www.gstatic.com/_/mss/search-next/_/js/k=search-next.aim.en_US.DrEvmsWGmck.2019.O/ck=search-next.aim.gHrEy2CO0Sc.L.B1.O/exm=AIvLTe/ed=1/cb=loaded_g_0/m=newModule?hl=en";

describe("Google AI Mode mss gstatic bridge (#710)", () => {
  beforeEach(() => resetAssetBases());

  it("bridges a refused token-form miss to the observed gstatic spine of the same app", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE);
    const seen: string[] = [];
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { seen.push(url); return js(); },
      "mss-bridge",
    );
    expect(rec?.url).toBe(GSTATIC_BRIDGED);
    expect(seen).toEqual([GSTATIC_BRIDGED]);
  });

  it("tries the same-origin token base first and the gstatic bridge second", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", observed);
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE);
    const seen: string[] = [];
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { seen.push(url); return new Response("no", { status: 404 }); },
    );
    expect(rec).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain(TOKEN_A);
    expect(seen[1]).toBe(GSTATIC_BRIDGED);
  });

  it("does not bridge across app namespaces", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE.replace("/mss/search-next/", "/mss/search/"));
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { throw new Error("mismatched app must not fetch: " + url); },
    );
    expect(rec).toBeNull();
  });

  it("does not bridge when the target tail does not end in a module segment", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE);
    const notModule = target.replace("/m=newModule?hl=en", "/ed=1?hl=en");
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      notModule,
      new Headers(),
      async (url) => { throw new Error("non-module tail must not fetch: " + url); },
    );
    expect(rec).toBeNull();
  });

  it("rejects module segments outside the Google module-name shape", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE);
    const evil = target.replace("m=newModule", "m=new%2emodule");
    const rec = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      evil,
      new Headers(),
      async (url) => { throw new Error("unsafe module segment must not fetch: " + url); },
    );
    expect(rec).toBeNull();
  });

  it("spends the target's retry opportunity only once across bridge attempts", async () => {
    recordScriptUrl("https://www.google.com/search?q=ai", GSTATIC_SPINE);
    const first = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async () => new Response("missing", { status: 404 }),
    );
    expect(first).toBeNull();
    const second = await recoverFlagSurgeryScript(
      "https://www.google.com/search?q=ai",
      target,
      new Headers(),
      async (url) => { throw new Error("deduped target must not fetch: " + url); },
    );
    expect(second).toBeNull();
  });
});
