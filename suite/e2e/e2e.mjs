/* Real-Chromium E2E harness (issue #35). The transport-level compat
   suite cannot see browser-runtime behavior; this harness launches a
   controlled Chromium, registers the built engine (app/dist through
   zeolite-server), loads deterministic fixture origins through it,
   runs page JavaScript and asserts routing, browser APIs, rewriter
   seams, and the #32/#34 privacy properties.

   How a browser-direct escape is distinguished from an engine request
   (issue #35 acceptance):
   1. Canary: fixture /api/data sends no CORS headers. A browser-direct
      cross-origin fetch from the engine page is unreadable (CORS
      error); an engine-served response is (applyEngineCors stamps the
      engine's facts). Reading the body is proof of routing.
   2. Wire log: the engine re-stamps Referer from the real destination,
      so any fixture hit whose Referer mentions the engine origin or a
      /j/ route was sent browser-direct.
   3. CDP: the network capture must show no fixture-origin request that
      was served with fromServiceWorker !== true, or that failed with
      no response at all. A request whose SW-served stream the page
      aborted afterwards (EventSource close) reports loadingFailed WITH
      its 200: the response did come from the engine, so it is not an
      escape. The gate fails only on positive evidence.

   #544: the fixtures ship a plaintext ws:// echo endpoint (bridged
      direct-vs-proxied) and a self-signed TLS origin for wss://. The
      proxied wss arm cannot verify that cert inside the wasm
      transport, so that check pins the honest bounded failure.
      Honest gaps (documented, not faked): the SW-restart group is
      not covered, and nothing pins engine health after the #550
      dominspect group because the engine degrades there (#641) -
      see suite/e2e/README.md. The #36 rewriter
      constructs have
      real-Chromium checks below (meta refresh, iframe srcdoc, base
      href, srcset data URL candidates); SVG paint url() attributes
      are covered by the rewriter's Rust unit tests instead (a
      computed-style check would only observe the unresolvable-
      reference fallback, not the rewrite itself).

   Run: node suite/e2e/e2e.mjs   (from the repo root, after
   `cargo build -p zeolite-server --release`, an app/dist build with
   the wasm artifacts, `npm install` in suite/e2e, and
   `npx playwright install chromium`). */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { startFixture, startTlsFixture, ORIGIN_A, ORIGIN_B, ORIGIN_T } from "./fixtures.mjs";

const ENGINE = "http://127.0.0.1:6002";
const results = [];
const recorders = [];
let engineProc = null;
let engineErr = [];
let browser = null;
let context = null;
let fixtureA = null;
let fixtureB = null;
let fixtureT = null;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(a, b, msg) {
  if (a !== b) throw new Error(msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log("[PASS] " + name + (detail ? " | " + detail : ""));
  } catch (err) {
    results.push({ name, ok: false, error: String(err?.message ?? err) });
    console.log("[FAIL] " + name + " | " + String(err?.message ?? err));
  }
}

async function waitFor(label, timeoutMs, fn) {
  const end = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await sleep(200);
  }
  throw new Error("timeout waiting for " + label + (last ? "; last error: " + last : ""));
}

/* CDP recorder: fails only on positive evidence of a browser-direct
   fixture request (a response NOT served by the service worker, or a
   failure that never received any response - status 0). An SW-served
   stream the page later aborts (es.close()) reports loadingFailed
   alongside its 200: served by the engine, not an escape (#34). */
function attachRecorder(pg) {
  const rec = { requests: [] };
  (async () => {
    const cdp = await pg.context().newCDPSession(pg);
    await cdp.send("Network.enable");
    cdp.on("Network.requestWillBeSent", (p) => {
      rec.requests.push({ id: p.requestId, url: p.request.url, fromSW: undefined, failed: false, status: 0 });
    });
    cdp.on("Network.responseReceived", (p) => {
      const e = rec.requests.find((r) => r.id === p.requestId);
      if (e) {
        e.fromSW = p.response.fromServiceWorker === true;
        e.status = p.response.status;
      }
    });
    cdp.on("Network.loadingFailed", (p) => {
      const e = rec.requests.find((r) => r.id === p.requestId);
      if (e) e.failed = true;
    });
  })().catch((e) => console.log("[WARN] CDP attach failed: " + e));
  recorders.push(rec);
  return rec;
}

async function frameWith(pg, sel, prefix = ENGINE + "/j/") {
  for (const f of pg.frames()) {
    try {
      if (prefix && !f.url().startsWith(prefix)) continue;
      if ((await f.locator(sel).count()) > 0) return f;
    } catch {}
  }
  return null;
}

async function openProxied(target, marker = "#zl-marker", ctx = context, prefix = ENGINE + "/j/") {
  const pg = await ctx.newPage();
  const rec = attachRecorder(pg);
  await pg.goto(ENGINE + "/?url=" + encodeURIComponent(target));
  let frame = null;
  try {
    frame = await waitFor("proxied frame for " + target, 45000, () => frameWith(pg, marker, prefix));
  } catch (e) {
    const status = await pg
      .evaluate(() => document.getElementById("zl-status")?.textContent ?? "(no status node)")
      .catch(() => "(page evaluate failed)");
    /* Registration probe: when the embed fails, say which registration
       forms the running Chromium accepts. The first browser run of
       this suite (30 Sep 2026) failed everything on one line: the SW
       bundle is an ES module and the embedder registered it as a
       classic script, so evaluation died and every later check timed
       out on a frame that could never exist. */
    const probe = await pg
      .evaluate(async () => {
        const out = {};
        try {
          await navigator.serviceWorker.register("/sw.js", { scope: "/" });
          out.classic = "registered";
        } catch (err) {
          out.classic = String(err?.message ?? err);
        }
        try {
          await navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" });
          out.module = "registered";
        } catch (err) {
          out.module = String(err?.message ?? err);
        }
        return out;
      })
      .catch(() => "(probe failed)");
    throw new Error(
      e.message + "; embedder status: " + status + "; registration probe: " + JSON.stringify(probe) + "; url: " + pg.url(),
    );
  }
  return { page: pg, frame, rec };
}

async function evalIn(frame, label, js, timeoutMs = 15000) {
  /* Playwright treats a string argument to evaluate() as an
     EXPRESSION, never as a function to invoke: the first browser run
     had every page probe "passing" evaluate with undefined because the
     function strings were evaluated to function values and dropped.
     Wrapping in "(" + js + ")()" makes the expression invoke the
     function and return its result. */
  return await Promise.race([
    frame.evaluate("(" + js + ")()"),
    sleep(timeoutMs).then(() => {
      throw new Error(label + ": page evaluate timed out");
    }),
  ]);
}

async function hostControl(pg, message, timeoutMs = 6000) {
  return await pg.evaluate(({ message, timeoutMs }) => new Promise((resolve) => {
    const ctl = (globalThis.__zlSwCtl||navigator.serviceWorker.controller);
    if (!ctl) return resolve({ ok: false, status: "unavailable", error: "no controller" });
    const ch = new MessageChannel();
    let done = false;
    let timer;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ch.port1.onmessage = null;
      ch.port1.close();
      ch.port2.close();
      resolve(value);
    };
    timer = setTimeout(() => finish({ ok: false, status: "unavailable", error: "timeout" }), timeoutMs);
    ch.port1.onmessage = (e) => finish(e.data);
    try { ctl.postMessage(message, [ch.port2]); }
    catch { finish({ ok: false, status: "unavailable", error: "postMessage failed" }); }
  }), { message, timeoutMs });
}
/* #550: deterministic clientId discovery for one freshly opened
   proxied page. A unique same-virtual-origin fetch is engine-proxied
   and logged with the frame's clientId; scanning the netlog for the
   token names the exact client, instead of guessing the newest row
   (older checks leave live streams behind). */
async function probeClientId(page, frame) {
  const token = "zl-di-probe-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await frame.evaluate((t) => fetch(t).catch(() => {}), token);
  const logs = await hostControl(page, { type: "zl:getNetLog", since: 0 });
  const row = logs.entries.find((e) => JSON.stringify(e).indexOf(token) !== -1);
  assert(row, "probe row missing from the netlog");
  return row.clientId;
}

/* #544: one page-side ws round trip as an evalIn body. The in-page
   promise settles on first echo, on close, or on its own deadline -
   never a silent hang - so the checks can pin exact outcomes. */
function wsEchoProbeJs(url, payload, timeoutMs) {
  return "async () => new Promise((resolve) => { const out = { events: [] }; const ws = new WebSocket(" + JSON.stringify(url) + "); const done = (v) => { try { ws.close(); } catch (e) {} resolve(v); }; const t = setTimeout(() => done({ events: out.events, timeout: true }), " + timeoutMs + "); ws.onerror = () => out.events.push('error'); ws.onclose = (e) => { clearTimeout(t); done({ events: out.events, failed: { code: e.code, wasClean: e.wasClean, reason: e.reason } }); }; ws.onopen = () => { out.events.push('open'); ws.onmessage = (e) => { clearTimeout(t); done({ events: out.events, echo: e.data }); }; ws.onclose = (e) => out.events.push('close-after-open:' + e.code); ws.send(" + JSON.stringify(payload) + "); }; })";
}

async function startEngine() {
  const bin = resolve("target/release/zeolite-server");
  if (!existsSync(bin)) {
    throw new Error("zeolite-server not built: " + bin + " (cargo build -p zeolite-server --release)");
  }
  engineProc = spawn(bin, ["--port", "6002", "--static", resolve("app/dist")], {
    env: {
      ...process.env,
      /* Test-only SSRF hatch: the engine may reach the loopback
         fixture origins. Same two-key escape the compat job uses
         (#213: one variable alone must never disable the policy). */
      ZL_TEST_ALLOW_PRIVATE_DESTS: "1",
      ZL_TEST_EGRESS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engineProc.stdout.on("data", (c) => engineErr.push(String(c)));
  engineProc.stderr.on("data", (c) => engineErr.push(String(c)));
  await waitFor("engine on " + ENGINE, 60000, async () => {
    try {
      const r = await fetch(ENGINE + "/");
      return r.status === 200;
    } catch {
      return false;
    }
  });
  await waitFor("sw.js served", 20000, async () => {
    try {
      const r = await fetch(ENGINE + "/sw.js");
      return r.status === 200;
    } catch {
      return false;
    }
  });
}

async function fixtureHits(fx, path) {
  const hits = await (await fetch(fx.origin + "/__hits")).json();
  return path ? hits.filter((h) => h.path === path) : hits;
}

async function main() {
  console.log("== Zeolite browser E2E (issue #35) ==");
  fixtureA = await startFixture(7101);
  fixtureB = await startFixture(7102);
  fixtureT = await startTlsFixture(7103);
  await startEngine();

  await check("engine serves the built bundle (index + sw.js)", async () => {
    const sw = await fetch(ENGINE + "/sw.js");
    eq(sw.status, 200, "sw.js status");
    const ix = await fetch(ENGINE + "/?url=x");
    eq(ix.status, 200, "index status");
    return "ok";
  });

  browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
  context = await browser.newContext();

  /* ---- embed + routing ------------------------------------------- */

  await check("embed: the SW controls the engine page and the target renders proxied", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    eq(await frame.locator("#zl-marker").textContent(), "zl-fixture-page", "marker");
    const controlled = await page.evaluate(() => (globalThis.__zlSwCtl||navigator.serviceWorker.controller) !== null);
    assert(controlled, "no SW controller on the engine page");
    assert(page.url().startsWith(ENGINE), "embed URL");
    return "frame " + frame.url().slice(0, 44);
  });

  /* Fail fast: every later check opens the same proxied frame, so a
     broken embed would just burn its 45s timeout twenty-seven more
     times and the log would say nothing new. */
  if (results[results.length - 1].ok !== true) {
    console.log("");
    console.log("[HARNESS] embed failed; skipping the remaining checks (all of them need a proxied frame).");
    console.log("engine server output tail:");
    console.log(engineErr.join("").split("\n").slice(-30).join("\n"));
    process.exitCode = 1;
    return;
  }
  /* ---- #495: host-only Zeolite Doctor ----------------------------- */

  await check("doctor: passive report proves only observed host facts and emits KDL (#495)", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    const ping = await hostControl(page, { type: "zl:ping" });
    const transportBefore = await hostControl(page, { type: "zl:transport" });
    assert(ping?.ok === true && typeof ping.version === "string", "ping unavailable: " + JSON.stringify(ping));
    assert(transportBefore?.ok === true, "transport poll unavailable before Doctor");
    const report = await hostControl(page, {
      type: "zl:doctor", expectedScope: ENGINE + "/", expectedVersion: ping.version, format: "kdl",
    });
    assert(report?.ok === true, "doctor refused: " + JSON.stringify(report));
    eq(report.schemaVersion, 1, "doctor schema");
    const byCode = Object.fromEntries(report.checks.map((c) => [c.code, c]));
    eq(byCode["worker.running"]?.status, "pass", "worker.running");
    eq(byCode["worker.boot"]?.status, "pass", "worker.boot");
    eq(byCode["worker.scope"]?.status, "pass", "worker.scope");
    eq(byCode["bundle.version"]?.status, "pass", "bundle.version");
    eq(byCode["worker.client-control"]?.status, "unknown", "no selected client must remain unknown");
    eq(byCode["assets.bootstrap"]?.status, "skipped", "passive Doctor must not probe assets");
    assert(typeof report.kdl === "string" && report.kdl.startsWith("zeolite-doctor version=1"), "missing Doctor KDL");
    assert(!report.kdl.includes(ORIGIN_A), "Doctor KDL leaked target origin");
    const pingAfter = await hostControl(page, { type: "zl:ping" });
    const transportAfter = await hostControl(page, { type: "zl:transport" });
    for (const key of ["version", "prefix", "scheme", "httpsUpgrade", "imageLazy", "navHandles", "queryRoutes"])
      eq(pingAfter[key], ping[key], "passive Doctor changed ping field " + key);
    eq(JSON.stringify(pingAfter.experimental), JSON.stringify(ping.experimental), "passive Doctor changed experimental flags");
    eq(transportAfter.engine, transportBefore.engine, "passive Doctor changed transport engine");
    const mismatch = await hostControl(page, {
      type: "zl:doctor", expectedScope: ENGINE + "/wrong/", expectedVersion: "definitely-not-" + ping.version,
    });
    const mismatchByCode = Object.fromEntries(mismatch.checks.map((c) => [c.code, c]));
    eq(mismatchByCode["worker.scope"]?.status, "fail", "wrong expected scope");
    eq(mismatchByCode["bundle.version"]?.status, "fail", "wrong expected version");
    assert(mismatch.healthy === false, "confirmed scope/version mismatch must make health false");
    return "passive facts + KDL + scope/version mismatch";
  });

  await check("doctor: verifies live proxied client and rejects fake identity (#495)", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    const logs = await hostControl(page, { type: "zl:getNetLog", since: 0 });
    assert(Array.isArray(logs?.entries), "netlog unavailable");
    const row = logs.entries.find((e) => typeof e.clientId === "string" && e.clientId.length > 0);
    assert(row, "no worker-attributed proxied client in netlog");
    const live = await hostControl(page, { type: "zl:doctor", clientId: row.clientId });
    eq(live?.checks?.find((c) => c.code === "worker.client-control")?.status, "pass", "live selected client");
    const fake = await hostControl(page, { type: "zl:doctor", clientId: "not-a-real-client" });
    eq(fake?.checks?.find((c) => c.code === "worker.client-control")?.status, "fail", "fake selected client");
    assert(fake.healthy === false, "confirmed client failure must make health false");
    return "live=pass fake=fail";
  });

  await check("doctor: proxied page cannot inspect host integration state (#495)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const report = await evalIn(frame, "Doctor from proxied page", '() => new Promise((res) => { const ch = new MessageChannel(); const ctl = (globalThis.__zlSwCtl||navigator.serviceWorker.controller); if (!ctl) return res({ ok: false, error: "no controller" }); ctl.postMessage({ type: "zl:doctor", format: "kdl" }, [ch.port2]); ch.port1.onmessage = (e) => res(e.data); setTimeout(() => res({ ok: false, error: "timeout" }), 5000); })');
    eq(report?.ok, false, "proxied doctor call must fail");
    eq(report?.error, "host-only control message", "Doctor gate reason");
    assert(report.kdl === undefined, "refused proxied page received Doctor KDL");
    return "host-only refusal";
  });

  await check("doctor: standalone DevTools reports unavailable without a controlling worker (#495)", async () => {
    const isolated = await browser.newContext({ serviceWorkers: "block" });
    try {
      const pg = await isolated.newPage();
      await pg.goto(ENGINE + "/devtools.html");
      eq(await pg.evaluate(() => (globalThis.__zlSwCtl||navigator.serviceWorker.controller) === null), true, "blocked context unexpectedly controlled");
      await pg.locator("#doctorInspect").click();
      const status = await pg.locator("#doctorStatus").textContent();
      assert(String(status).startsWith("Unavailable:"), "Doctor UI did not expose unavailable state: " + status);
      return status;
    } finally {
      await isolated.close();
    }
  });
  await check("doctor: explicit bundle probe checks fixed same-origin assets only (#495)", async () => {
    const { page, rec } = await openProxied(ORIGIN_A + "/dir/page.html");
    const before = rec.requests.length;
    const report = await hostControl(page, { type: "zl:doctor", probeAssets: true });
    assert(report?.ok === true, "Doctor asset probe refused");
    const assets = report.checks.filter((c) => c.code.startsWith("assets."));
    /* #614: the cookies-wasm bundle joined the same-origin asset set */
    eq(assets.length, 12, "asset check count");
    for (const a of assets) eq(a.status, "pass", a.code + " should be a verified local asset: " + JSON.stringify(a));
    eq(report.checks.find((c) => c.code === "worker.service-worker-allowed")?.status, "pass",
      "Service-Worker-Allowed deployment contract");
    eq(report.checks.find((c) => c.code === "worker.cache-policy")?.status, "pass",
      "worker cache revalidation deployment contract");
    const requested = rec.requests.slice(before).map((r) => r.url);
    assert(requested.every((u) => u.startsWith(ENGINE)), "Doctor asset probe contacted non-engine origin: " + JSON.stringify(requested));
    return assets.map((a) => a.code + "=" + a.status).join(" ");
  });


  await check("doctor: missing rewriter WASM is a named deployment failure (#495)", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    const wasm = resolve("app/dist/rewriter_wasm_bg.wasm");
    const held = wasm + ".doctor-missing";
    assert(existsSync(wasm), "built rewriter WASM fixture is missing before test");
    renameSync(wasm, held);
    try {
      const report = await hostControl(page, { type: "zl:doctor", probeAssets: true });
      const check = report?.checks?.find((c) => c.code === "assets.rewriter-wasm");
      eq(check?.status, "fail", "missing rewriter WASM status");
      assert(String(check?.summary).includes("missing") || String(check?.summary).includes("redirect"),
        "missing WASM did not produce actionable evidence: " + JSON.stringify(check));
      assert(report.healthy === false, "known missing runtime asset must make Doctor health false");
      return "assets.rewriter-wasm=fail";
    } finally {
      renameSync(held, wasm);
    }
  });
  await check("doctor: malformed policy.kdl is a real Chromium config failure (#495)", async () => {
    const policy = resolve("app/dist/policy.kdl");
    const hadPolicy = existsSync(policy);
    const original = hadPolicy ? readFileSync(policy) : null;
    const isolated = await browser.newContext();
    writeFileSync(policy, 'rule "broken" {\n', "utf8");
    try {
      const { page } = await openProxied(ORIGIN_A + "/dir/page.html", "#zl-marker", isolated);
      const report = await hostControl(page, { type: "zl:doctor" });
      const cfg = report?.checks?.find((c) => c.code === "config.policy");
      eq(cfg?.status, "fail", "malformed policy.kdl");
      assert(report.healthy === false, "malformed policy must make Doctor health false");
      assert(!JSON.stringify(report).includes('rule "broken"'), "Doctor leaked malformed KDL contents");
      return "config.policy=fail";
    } finally {
      await isolated.close();
      if (hadPolicy) writeFileSync(policy, original);
      else if (existsSync(policy)) unlinkSync(policy);
    }
  });
  await check("routing: an absolute cross-origin link navigates through the engine", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    await (await waitFor("frame", 10000, () => frameWith(page, "#zl-marker"))).locator("#abs").click();
    const landing = await waitFor("landing frame", 30000, () => frameWith(page, "#zl-landing"));
    assert(landing.url().startsWith(ENGINE + "/j/"), "landing frame URL is not an engine route: " + landing.url());
    eq(await landing.locator("#zl-landing").textContent(), "zl-landing", "landing marker");
    return landing.url().slice(0, 44);
  });

  await check("routing: a navguard marker route 302s once to the visible handle form and serves the target (#28 SW branch, #612/#634 contract)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    /* The worker-side NAV branch: the runtime guard writes
       /__zl_nav__/<b64u target> and the SW resolves it. Contract
       change (#612/#634): serving the document AT the bare marker
       route left /__zl_nav__/<b64u> in the committed URL, where site
       JS copies it into destination-bound paths (the Microsoft
       escaped-path 400 class). A top-level document GET on the
       marker route must now 302 ONCE to the visible handle form
       (the query shape, queryRoutes on in this harness) and the
       engine serves the destination content there. */
    const tail = Buffer.from(ORIGIN_B + "/dir/landing.html", "utf8").toString("base64url");
    const resp = await pg.goto(ENGINE + "/__zl_nav__/" + tail);
    eq(await pg.locator("#zl-landing").textContent(), "zl-landing", "landing served through the handle route");
    /* stored-handle transport: the committed URL is the CLEAN real path, no token */
    assert(pg.url().startsWith(ENGINE + "/dir/landing.html"), "navigation did not land on the clean form: " + pg.url());
    assert(!pg.url().includes("zlNavh="), "nav token in the committed URL: " + pg.url());
    assert(!pg.url().includes("/__zl_nav__/"), "the marker route stayed in the committed URL: " + pg.url());
    /* Stored-handle transport: two hops - marker -> navset mint route (SW
       302 + nav-store record) -> clean committed tail. */
    const prev = resp?.request()?.redirectedFrom?.();
    assert(prev, "the marker route served the document in place (no 302)");
    assert(prev.url().startsWith(ENGINE + "/zlsw/navset?h="), "hop 1 did not land on the navset route: " + prev.url());
    const first = prev.redirectedFrom();
    assert(first, "missing the marker hop");
    assert(first.url().startsWith(ENGINE + "/__zl_nav__/"), "redirect chain did not start at the marker route: " + first.url());
    assert(!first.redirectedFrom(), "more than two redirect hops: " + first.url());
    return "302 to " + pg.url().slice(0, 44) + "...";
  });

  await check("routing: a relative link resolves against the virtual target", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    await (await waitFor("frame", 10000, () => frameWith(page, "#zl-marker"))).locator("#rel").click();
    const landing = await waitFor("landing frame", 30000, () => frameWith(page, "#zl-landing"));
    assert(landing.url().startsWith(ENGINE + "/j/"), "landing frame URL is not an engine route: " + landing.url());
    return landing.url().slice(0, 44);
  });

  await check("routing: a 302 redirect is followed engine-side", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    await (await waitFor("frame", 10000, () => frameWith(page, "#zl-marker"))).locator("#redir").click();
    /* #787 pane re-anchor: a same-origin path-changing redirect hop
       answers the pane navigation with the CLEAN committed path (the
       same contract as the stored-handle top-level 302 above), not a
       /j/ token route. The landing frame must still be engine-served,
       token-free and free of the target origin. */
    const landing = await waitFor("landing frame", 30000, () => frameWith(page, "#zl-landing", ENGINE));
    const u = new URL(landing.url());
    eq(u.pathname, "/dir/landing.html", "post-redirect committed path is not the clean form: " + landing.url());
    assert(!u.search.includes("zlNavh"), "nav token in the committed URL: " + landing.url());
    assert(!landing.url().includes("/__zl_nav__/"), "marker route stayed in the committed URL: " + landing.url());
    assert(!landing.url().includes(ORIGIN_A), "redirect route exposed the target origin: " + landing.url());
    eq(await landing.locator("#zl-landing").textContent(), "zl-landing", "landing served through the engine");
    return "302 to " + u.pathname;
  });

  await check("navigation: direct and proxied fragments match across initial load, redirect, meta, form, anchors and history (#543)", async () => {
    const direct = await context.newPage();
    let directInitial;
    try {
      await direct.goto(ORIGIN_A + "/dir/fragment.html#initial-target");
      await direct.locator("#initial-target").waitFor();
      directInitial = await direct.evaluate(() => ({
        hash: location.hash,
        top: document.getElementById("initial-target").getBoundingClientRect().top,
      }));
    } finally { await direct.close(); }
    const initial = await openProxied(ORIGIN_A + "/dir/fragment.html#initial-target", "#initial-target");
    const proxiedInitial = await initial.frame.evaluate(() => ({
      hash: location.hash,
      top: document.getElementById("initial-target").getBoundingClientRect().top,
    }));
    eq(proxiedInitial.hash, directInitial.hash, "initial fragment");
    assert(Math.abs(proxiedInitial.top - directInitial.top) < 4, "initial anchor scroll differs from direct Chromium");

    const directRedirect = await context.newPage();
    let directRedirectResult;
    try {
      await directRedirect.goto(ORIGIN_A + "/dir/fragment-redirect");
      await directRedirect.locator("#redirect-target").waitFor();
      directRedirectResult = await directRedirect.evaluate(() => ({
        hash: location.hash,
        top: document.getElementById("redirect-target").getBoundingClientRect().top,
      }));
    } finally { await directRedirect.close(); }
    /* #787: the initial pane load follows the fixture 302 engine-side
       and re-anchors to the clean committed path, so the frame search
       must accept any engine-origin URL, not just /j/ routes. */
    const redirect = await openProxied(ORIGIN_A + "/dir/fragment-redirect", "#redirect-target", context, ENGINE);
    const proxiedRedirectResult = await redirect.frame.evaluate(() => ({
      hash: location.hash,
      top: document.getElementById("redirect-target").getBoundingClientRect().top,
    }));
    eq(proxiedRedirectResult.hash, directRedirectResult.hash, "redirect fragment");
    assert(Math.abs(proxiedRedirectResult.top - directRedirectResult.top) < 4, "redirect fragment scroll differs from direct Chromium");
    assert(redirect.frame.url().startsWith(ENGINE) && !redirect.frame.url().includes(ORIGIN_A), "redirect route exposed the target origin");

    const directMeta = await context.newPage();
    try {
      await directMeta.goto(ORIGIN_A + "/dir/fragment-meta.html");
      await directMeta.locator("#meta-target").waitFor({ timeout: 12000 });
      const directHash = await directMeta.evaluate(() => location.hash);
      const meta = await openProxied(ORIGIN_A + "/dir/fragment-meta.html", "#meta-target");
      eq(await meta.frame.evaluate(() => location.hash), directHash, "meta refresh fragment");
    } finally { await directMeta.close(); }

    const directForm = await context.newPage();
    try {
      await directForm.goto(ORIGIN_A + "/dir/fragment-form.html");
      await directForm.locator("#fragment-form button").click();
      await directForm.locator("#form-target").waitFor();
      const directHash = await directForm.evaluate(() => location.hash);
      const form = await openProxied(ORIGIN_A + "/dir/fragment-form.html", "#form-ready");
      await form.frame.locator("#fragment-form button").click();
      const target = await waitFor("proxied form fragment target", 20000, () => frameWith(form.page, "#form-target"));
      eq(await target.evaluate(() => location.hash), directHash, "form navigation fragment");
    } finally { await directForm.close(); }

    const directHistory = await context.newPage();
    let directHistoryHash;
    try {
      await directHistory.goto(ORIGIN_A + "/dir/fragment.html#history-start");
      await directHistory.locator("#fragment-anchor").click();
      await directHistory.waitForFunction(() => location.hash === "#anchor-target");
      await directHistory.evaluate(() => history.back());
      await directHistory.waitForFunction(() => location.hash === "#history-start");
      await directHistory.evaluate(() => history.forward());
      await directHistory.waitForFunction(() => location.hash === "#anchor-target");
      directHistoryHash = await directHistory.evaluate(() => location.hash);
    } finally { await directHistory.close(); }
    const history = await openProxied(ORIGIN_A + "/dir/fragment.html#history-start", "#history-start");
    await history.frame.locator("#fragment-anchor").click();
    await history.frame.waitForFunction(() => location.hash === "#anchor-target");
    await history.frame.evaluate(() => history.back());
    await history.frame.waitForFunction(() => location.hash === "#history-start");
    await history.frame.evaluate(() => history.forward());
    await history.frame.waitForFunction(() => location.hash === "#anchor-target");
    eq(await history.frame.evaluate(() => location.hash), directHistoryHash, "anchor history back/forward");

    const hits = await fixtureHits(fixtureA);
    const fragmentHits = hits.filter((h) => h.path.startsWith("/dir/fragment"));
    assert(fragmentHits.length > 0, "fragment fixture produced no upstream requests");
    assert(fragmentHits.every((h) => !h.path.includes("#")), "a fragment reached the upstream HTTP request line");
    return fragmentHits.length + " upstream fragment routes; direct/proxied fragment navigation agrees";
  });

  await check("routing: SPA pushState re-anchors engine-side and the router reads the virtual path (#236)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "pushState", `async () => {
      history.pushState(null, "", "/spa-here");
      const r = await fetch("/api/data");
      const j = await r.json();
      return {
        href: location.href,
        virt: window.__zl ? window.__zl.href : null,
        status: r.status,
        zl: j.zl,
      };
    }`);
    /* #236 + stored-handle transport: the native URL re-commits the
       CLEAN real path (never a token, never a prel park), the virtual
       location carries exactly what the router pushed. */
    assert(out.href.startsWith(ENGINE), "SPA URL left the engine origin: " + out.href);
    eq(new URL(out.href).pathname, "/spa-here", "pushState did not commit the clean path: " + out.href);
    assert(!out.href.includes("zlNavh="), "pushState committed a token: " + out.href);
    assert(!out.href.includes("/__zl_prel__/"), "pushState parked on the prel route: " + out.href);
    eq(out.virt, ENGINE + "/spa-here", "the virtual location the router reads");
    eq(out.zl, "api", "rerouted fetch body");
    return out.virt + " @ " + out.href.slice(0, 48);
  });

  await check("routing: a pathname-routed SPA matches its route without a document reload (#236)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/spa/home", "#zl-spa-marker");
    eq(await frame.locator("#zl-spa-route").textContent(), "/spa/home", "router matched the virtual path");
    await frame.locator("#zl-spa-go").click();
    const t = await waitFor("spa route swap", 10000, async () => {
      const x = await frame.locator("#zl-spa-route").textContent();
      return x === "/spa/about?q=1" ? x : null;
    });
    /* the eval counter proves the same document served both routes: a
       fallback document reload would reset it to 1 on a new context */
    const n = await evalIn(frame, "spa eval counter", `() => window.__zlSpaN`);
    eq(n, 1, "the document reloaded instead of routing in-app");
    return t;
  });

  await check("routing: a deep-link reload of the pushed route restores the same page (#236)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/spa/home", "#zl-spa-marker");
    await frame.locator("#zl-spa-go").click();
    await waitFor("spa route swap", 10000, async () => {
      const x = await frame.locator("#zl-spa-route").textContent();
      return x === "/spa/about?q=1" ? x : null;
    });
    const pushed = frame.url();
    assert(pushed.startsWith(ENGINE), "pushed URL left the engine origin: " + pushed);
    /* stored-handle transport: the pushed URL is the clean virtual
       path itself, no token, no prel park */
    eq(new URL(pushed).pathname + new URL(pushed).search, "/spa/about?q=1", "pushed URL is not the clean path: " + pushed);
    assert(!pushed.includes("zlNavh="), "pushed URL carries a token: " + pushed);
    assert(!pushed.includes("7101"), "pushed URL leaks the fixture origin: " + pushed);
    /* the deep link is the re-anchored engine route itself: a fresh
       top-level load of it must decode back to /spa/about?q=1 */
    await page.goto(pushed);
    await waitFor("restored route", 45000, () =>
      page.locator("#zl-spa-route").textContent().then((x) => (x === "/spa/about?q=1" ? x : null)),
    );
    return pushed.slice(0, 60) + "...";
  });

  await check("routing: reload keeps the page proxied", async () => {
    const { page } = await openProxied(ORIGIN_A + "/dir/page.html");
    await page.reload();
    const frame = await waitFor("frame after reload", 45000, () => frameWith(page, "#zl-marker"));
    eq(await frame.locator("#zl-marker").textContent(), "zl-fixture-page", "marker after reload");
    return frame.url().slice(0, 44);
  });

  /* ---- #63: opaque initial-navigation handles ---------------------- */

  await check("handle: zl:navHandle mints a query-shape initial-navigation route (#63, always-on Injector)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    /* A host page at the engine scope root asks the worker for a
       handle - the adoption path a host app takes instead of the
       plaintext ?url= embed. The Injector is always on, so the
       reply is the navset mint route; the SW lands the clean real
       path with no token anywhere page-visible. */
    await pg.goto(ENGINE + "/");
    const dest = ORIGIN_B + "/dir/landing.html";
    const handle = await pg.evaluate((d) => new Promise((res) => {
      const ch = new MessageChannel();
      const ctl = (globalThis.__zlSwCtl||navigator.serviceWorker.controller);
      if (!ctl) return res({ ok: false, error: "no controller" });
      ctl.postMessage({ type: "zl:navHandle", dest: d }, [ch.port2]);
      ch.port1.onmessage = (e) => res(e.data);
      setTimeout(() => res({ ok: false, error: "timeout" }), 5000);
    }), dest);
    assert(handle.ok, "navHandle refused: " + JSON.stringify(handle));
    /* stored-handle transport: the mint reply is the navset route; the committed
       URL afterwards is the clean real path, the token lives in the nav store */
    assert(String(handle.url).startsWith("/zlsw/navset?h="), "handle route shape: " + handle.url);
    assert(!String(handle.url).includes("zlNavh="), "query token in the mint route: " + handle.url);
    /* #144 is native now: the real path IS the committed pathname */
    assert(!JSON.stringify(handle).includes("7102"), "handle reply leaks the destination: " + JSON.stringify(handle));
    const pg2 = await context.newPage();
    attachRecorder(pg2);
    await pg2.goto(ENGINE + handle.url);
    eq(await pg2.locator("#zl-landing").textContent(), "zl-landing", "handle navigation served the target");
    assert(pg2.url().startsWith(ENGINE + "/dir/landing.html"), "handle navigation did not land on the clean form: " + pg2.url());
    assert(!pg2.url().includes("zlNavh="), "nav token page-visible in the committed URL: " + pg2.url());
    /* #144: the real path is visible in location.pathname, so a
       pathname-routing SPA sees a routable suffix, and a
       location-relative fetch resolves against the page's own
       directory upstream. */
    const pn = await pg2.evaluate(() => location.pathname);
    assert(pn.includes("/dir/landing.html"), "#144 path suffix not visible in location.pathname: " + pn);
    const rel = await pg2.evaluate(() => fetch("img.png").then((r) => r.status).catch(() => "err"));
    eq(String(rel), "200", "relative fetch from the handle page: " + rel);
    return "navigated via the clean committed URL, handle on the HttpOnly cookie";
  });

  await check("handle: a proxied page cannot mint navigation handles (#63/#41 gate)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    /* zl:navHandle is host-only: a proxied-page sender must get the
       generic host-only refusal, never a handle. */
    const r = await evalIn(frame, "navHandle from a proxied page", `() => new Promise((res) => {
      const ch = new MessageChannel();
      (globalThis.__zlSwCtl||navigator.serviceWorker.controller).postMessage({ type: "zl:navHandle", dest: ${JSON.stringify(ORIGIN_B + "/dir/landing.html")} }, [ch.port2]);
      ch.port1.onmessage = (e) => res(e.data);
      setTimeout(() => res({ ok: false, error: "timeout" }), 5000);
    })`);
    assert(!r.ok, "a proxied page minted a handle: " + JSON.stringify(r));
    eq(r.error, "host-only control message", "refusal reason");
    return "refused host-only";
  });

  /* ---- recovery (#31) --------------------------------------------- */

  await check("recovery: a malformed engine route answers the engine error page, never a bare strand (#31)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    /* "@@" is not in the base64url alphabet: decodePath returns null and
       the route is a bad route. As a navigation it must answer the
       engine-owned error page, not a bare text/plain 404. */
    const resp = await pg.goto(ENGINE + "/j/@@");
    const o = await pg.evaluate(() => ({
      href: location.href,
      meta: document.querySelector('meta[name="zl-error"]')?.getAttribute("content") ?? null,
      h1: document.querySelector("h1")?.textContent ?? "",
      text: (document.body?.textContent ?? "").trim().slice(0, 60),
    }));
    assert(o.meta, "no zl-error meta - the bad route answered a bare strand: " + JSON.stringify(o));
    const meta = JSON.parse(o.meta);
    eq(meta.category, "route", "bad-route category");
    eq(o.h1, "Could not load this page", "engine error page heading");
    eq(resp.status(), 404, "bad-route status");
    eq(o.href, ENGINE + "/j/@@", "the URL stayed the engine route (no redirect/strand)");
    return "category " + meta.category;
  });

  await check("recovery: an unroutable unlisted-site navigation lands on the engine error page (#31)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    /* An unlisted site (no siteconfig rules anywhere in this harness)
       on a loopback port with nothing listening: the transport fails
       and the navigation must answer the engine-owned error page while
       staying on the engine origin - never a blank page, never a
       browser-direct navigation. The SPA-flow regression for unlisted
       sites is the pushState check above (the fixtures are unlisted). */
    const dest = "http://127.0.0.1:7999/dir/page.html";
    const tail = Buffer.from(dest).toString("base64url");
    const resp = await pg.goto(ENGINE + "/j/" + tail);
    const o = await pg.evaluate(() => ({
      href: location.href,
      meta: document.querySelector('meta[name="zl-error"]')?.getAttribute("content") ?? null,
      h1: document.querySelector("h1")?.textContent ?? "",
      retry: document.querySelector("form")?.getAttribute("action") ?? "",
    }));
    assert(o.meta, "no zl-error meta - the failed navigation was a bare strand: " + JSON.stringify(o));
    const meta = JSON.parse(o.meta);
    assert(
      ["dns", "tls", "timeout", "blocked", "stream"].includes(meta.category),
      "unexpected failure category: " + o.meta,
    );
    eq(o.h1, "Could not load this page", "engine error page heading");
    eq(o.retry, "/j/" + tail, "retry action points at the same engine route");
    eq(resp.status(), 502, "transport failure status");
    assert(o.href.startsWith(ENGINE + "/j/"), "navigation left the engine origin: " + o.href);
    return "category " + meta.category;
  });

  /* ---- browser APIs ---------------------------------------------- */

  await check("api: same-origin (engine-path) fetch is rerouted to the fixture", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const zl = await evalIn(frame, "fetch reroute", `async () => {
      const r = await fetch("/api/data");
      return (await r.json()).zl;
    }`);
    eq(zl, "api", "rerouted fetch body");
    return "ok";
  });

  await check("privacy/api: cross-origin fetch to the no-CORS fixture is engine-served (#34 canary)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cross fetch", `async () => {
      try {
        const r = await fetch("${ORIGIN_B}/api/data");
        return "http " + r.status + " " + (await r.text());
      } catch (e) { return "CORS-ERROR " + e; }
    }`);
    assert(out.includes('"api"'), "cross-origin fetch was not engine-served (browser-direct = unreadable CORS error): " + out);
    return out;
  });

  await check("routing: a query-bearing fetch keeps its query exactly once (#38)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "query fetch", `async () => {
      const probe = async (url) => {
        try {
          const r = await fetch(url);
          return (await r.json()).url;
        } catch (e) { return "CORS-ERROR " + e; }
      };
      /* Cross-origin takes the #34 foreign path (the whole URL is the
         destination); same-origin takes an engine route (query outside
         the encoded destination). The #38 bug appended url.search to a
         foreign URL that already carried its query, so the fixture saw
         the query twice joined by a literal "?". */
      return JSON.stringify({
        cross: await probe("${ORIGIN_B}/api/echo?x=1&y=2"),
        same: await probe("/api/echo?x=1"),
      });
    }`);
    const o = JSON.parse(out);
    eq(o.cross, "/api/echo?x=1&y=2", "cross-origin query forwarded wrong (doubled or dropped): " + out);
    eq(o.same, "/api/echo?x=1", "same-origin query forwarded wrong (doubled or dropped): " + out);
    return out;
  });

  await check("api: cross-origin XHR to the no-CORS fixture is engine-served", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "xhr", `() => new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open("GET", "${ORIGIN_B}/api/data");
      x.onload = () => resolve("ok " + x.responseText);
      x.onerror = () => resolve("XHR-ERROR");
      x.send();
    })`);
    assert(out.includes('"api"'), "XHR was not engine-served: " + out);
    return out;
  });

  await check("api: EventSource (same virtual origin) receives streamed events", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "eventsource", `() => new Promise((resolve) => {
      const es = new EventSource("/sse");
      es.onmessage = (e) => { es.close(); resolve(e.data); };
      es.onerror = () => { es.close(); resolve("ES-ERROR"); };
      setTimeout(() => { es.close(); resolve("ES-TIMEOUT"); }, 12000);
    })`);
    eq(out, "zl-sse-1", "EventSource first event");
    return out;
  });

  await check("api: cross-origin EventSource to the no-CORS fixture is engine-served", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "eventsource cross", `() => new Promise((resolve) => {
      const es = new EventSource("${ORIGIN_B}/sse");
      es.onmessage = (e) => { es.close(); resolve(e.data); };
      es.onerror = () => { es.close(); resolve("ES-ERROR"); };
      setTimeout(() => { es.close(); resolve("ES-TIMEOUT"); }, 12000);
    })`);
    eq(out, "zl-sse-1", "cross-origin EventSource first event (browser-direct would be a CORS error)");
    return out;
  });

  await check("api: sendBeacon (engine path + cross-origin) both accepted", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "beacon", `() => {
      const a = navigator.sendBeacon("/beacon", "zl-beacon-local");
      const b = navigator.sendBeacon("${ORIGIN_B}/beacon", "zl-beacon-cross");
      return a + "/" + b;
    }`);
    eq(out, "true/true", "sendBeacon results");
    return out;
  });

  await check("privacy/api: the cross-origin beacon landed engine-forwarded (wire referer)", async () => {
    await sleep(800);
    const bh = await fixtureHits(fixtureB, "/beacon");
    assert(bh.length >= 1, "no /beacon hit recorded at fixture B");
    assert(bh.some((h) => h.body === "zl-beacon-cross"), "cross beacon body missing at the fixture");
    const direct = bh.filter((h) => (h.referer ?? "").includes("127.0.0.1:6002") || (h.referer ?? "").includes("/j/"));
    assert(direct.length === 0, "browser-direct beacon detected (engine-origin referer): " + JSON.stringify(direct));
    return "beacon referer: " + (bh[0].referer ?? "(none)");
  });

  await check("api: a classic worker is served with the prelude (importScripts + fetch routed)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "worker", `() => new Promise((resolve) => {
      const w = new Worker("/dir/worker.js");
      const msgs = [];
      w.onmessage = (e) => {
        msgs.push(e.data && e.data.type ? e.data.value : e.data);
        if (msgs.length >= 2) { w.terminate(); resolve(msgs.join(",")); }
      };
      w.onerror = (e) => { w.terminate(); resolve("WORKER-ERROR " + (e.message ?? "")); };
      setTimeout(() => { w.terminate(); resolve("WORKER-TIMEOUT " + msgs.join(",")); }, 15000);
    })`, 25000);
    eq(out, "wlib-ok,api", "worker messages");
    return out;
  });

  await check("api: SharedWorker real-Chromium sharing, site isolation, worker storage and port teardown (#547)", async () => {
    async function requestContext(frame, label) {
      return await evalIn(frame, label, `() => new Promise((resolve, reject) => {
        const w = window.__zlSharedWorker547 || new SharedWorker("/dir/shared-identity.js", { name: "zl-sharedworker-547-context", type: "classic" });
        window.__zlSharedWorker547 = w;
        const nonce = String(Date.now()) + Math.random();
        const timer = setTimeout(() => reject(new Error("shared worker context timeout")), 12000);
        w.port.onmessage = (e) => {
          const d = e.data || {};
          if (d.nonce !== nonce) return;
          clearTimeout(timer);
          if (d.error) reject(new Error(d.error));
          else resolve(d.value);
        };
        w.port.start();
        w.port.postMessage({ op: "context", nonce });
      })`);
    }
    async function pingContext(frame) {
      return await evalIn(frame, "shared worker surviving-port ping", `() => new Promise((resolve, reject) => {
        const w = window.__zlSharedWorker547;
        if (!w) return reject(new Error("shared worker handle missing"));
        const nonce = String(Date.now()) + Math.random();
        const timer = setTimeout(() => reject(new Error("shared worker ping timeout")), 8000);
        w.port.onmessage = (e) => {
          const d = e.data || {};
          if (d.nonce !== nonce) return;
          clearTimeout(timer);
          if (d.error) reject(new Error(d.error));
          else resolve(d.value);
        };
        w.port.postMessage({ op: "ping", nonce });
      })`);
    }
    async function closeSharedPort(frame) {
      await frame.evaluate(() => {
        try { window.__zlSharedWorker547?.port.close(); } catch {}
      });
    }

    const direct = await browser.newContext();
    let directA1, directA2, directB;
    try {
      const d1 = await direct.newPage();
      const d2 = await direct.newPage();
      const db = await direct.newPage();
      await Promise.all([
        d1.goto(ORIGIN_A + "/dir/page.html"),
        d2.goto(ORIGIN_A + "/dir/page.html"),
        db.goto(ORIGIN_B + "/dir/page.html"),
      ]);
      await d1.evaluate(() => { document.cookie = "shared547=direct-a; path=/"; });
      await db.evaluate(() => { document.cookie = "shared547=direct-b; path=/"; });
      async function nativeContext(pg) {
        return await pg.evaluate(() => new Promise((resolve, reject) => {
          const w = new SharedWorker("/dir/shared-identity.js", { name: "zl-sharedworker-547-context", type: "classic" });
          const nonce = String(Date.now()) + Math.random();
          const timer = setTimeout(() => reject(new Error("direct SharedWorker timeout")), 10000);
          w.port.onmessage = (e) => {
            if (e.data?.nonce !== nonce) return;
            clearTimeout(timer);
            if (e.data.error) reject(new Error(e.data.error));
            else resolve(e.data.value);
          };
          w.port.start();
          w.port.postMessage({ op: "context", nonce });
        }));
      }
      [directA1, directA2, directB] = await Promise.all([nativeContext(d1), nativeContext(d2), nativeContext(db)]);
      assert(directA1.id === directA2.id, "direct Chromium failed to share a same-origin, same-name worker");
      assert(directA1.namespace === directA2.namespace, "direct same-origin worker IDB namespace diverged");
      assert(directA1.id !== directB.id, "direct Chromium shared worker globals across origins");
      assert(directA1.namespace !== directB.namespace, "direct Chromium storage namespaces unexpectedly crossed origins");
    } finally {
      await direct.close();
    }

    const a1 = await openProxied(ORIGIN_A + "/dir/page.html");
    await a1.frame.evaluate(() => { document.cookie = "shared547=proxy-a; path=/"; });
    await sleep(400);
    const a1Info = await requestContext(a1.frame, "proxied shared worker A1");
    const a2 = await openProxied(ORIGIN_A + "/dir/page.html");
    const a2Info = await requestContext(a2.frame, "proxied shared worker A2");
    assert(a1Info.id === a2Info.id, "same virtual site across tabs did not share the worker global");
    assert(a1Info.namespace === a2Info.namespace, "same virtual site worker storage namespace diverged");
    assert(a2Info.connections >= 2, "the worker did not observe connections from both tabs: " + JSON.stringify(a2Info));
    assert(String(a1Info.cookie).includes("shared547=proxy-a"), "worker did not inherit the virtual site's cookie profile: " + JSON.stringify(a1Info.cookie));
    const a2Alive = await pingContext(a2.frame);
    assert(a2Alive.id === a1Info.id, "second tab's worker port did not remain live");

    const b = await openProxied(ORIGIN_B + "/dir/page.html");
    await b.frame.evaluate(() => { document.cookie = "shared547=proxy-b; path=/"; });
    await sleep(400);
    const bInfo = await requestContext(b.frame, "proxied shared worker B");
    assert(a1Info.id !== bInfo.id, "different virtual sites shared a SharedWorker global");
    assert(a1Info.namespace !== bInfo.namespace, "worker IndexedDB namespace crossed virtual sites");
    assert(String(bInfo.cookie).includes("shared547=proxy-b"), "second virtual site worker cookie profile missing: " + JSON.stringify(bInfo.cookie));
    assert(!String(bInfo.cookie).includes("shared547=proxy-a"), "first virtual site's cookie crossed into second worker");

    await closeSharedPort(a1.frame);
    await a1.page.close();
    const stillAlive = await pingContext(a2.frame);
    assert(stillAlive.id === a2Info.id, "closing one client disconnected the other tab's SharedWorker port");
    await closeSharedPort(a2.frame);
    await a2.page.close();

    /* Browsers may terminate a now-unreferenced SharedWorker at their
       discretion. The invariant is that a fresh connection still works
       and the per-site worker database survives that lifecycle edge. */
    await sleep(500);
    const a3 = await openProxied(ORIGIN_A + "/dir/page.html");
    const a3Info = await requestContext(a3.frame, "proxied SharedWorker after all prior ports closed");
    assert(a3Info.namespace === a1Info.namespace, "worker storage namespace was lost after port teardown");
    assert(String(a3Info.cookie).includes("shared547=proxy-a"), "cookie profile did not survive worker reconnect");
    return "direct Chromium baseline; same-site reuse; cross-site separation; site-scoped worker IDB/cookies; one-port close isolation; reconnect";
  });

  await check("api: network inspector distinguishes fetch, XHR, EventSource, beacon, worker, parser and navigation initiators (#545)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/initiator-page.html", "#init-marker");
    await frame.locator("#initiator-img").evaluate((img) => img.decode());
    const fetchValue = await evalIn(frame, "fetch initiator", `() => fetch("${ORIGIN_B}/api/initiator-probe?kind=fetch", { cache: "no-store" }).then(r => r.text())`);
    eq(fetchValue, "initiator-ok", "fetch initiator fixture");
    const xhrValue = await evalIn(frame, "XHR initiator", `() => new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("GET", "${ORIGIN_B}/api/initiator-probe?kind=xhr");
      x.onload = () => resolve(x.responseText);
      x.onerror = () => reject(new Error("XHR initiator probe failed"));
      x.send();
    })`);
    eq(xhrValue, "initiator-ok", "XHR initiator fixture");
    const eventValue = await evalIn(frame, "EventSource initiator", `() => new Promise((resolve, reject) => {
      const es = new EventSource("${ORIGIN_B}/api/initiator-probe?kind=eventsource");
      const timer = setTimeout(() => { es.close(); reject(new Error("EventSource initiator timeout")); }, 10000);
      es.onmessage = (e) => { clearTimeout(timer); es.close(); resolve(e.data); };
      es.onerror = () => { clearTimeout(timer); es.close(); reject(new Error("EventSource initiator failed")); };
    })`);
    eq(eventValue, "eventsource-ok", "EventSource initiator fixture");
    const beacon = await evalIn(frame, "sendBeacon initiator", `() => navigator.sendBeacon("${ORIGIN_B}/api/initiator-probe?kind=beacon", "body-never-record-this-547")`);
    eq(beacon, true, "sendBeacon accepted");
    const workerValue = await evalIn(frame, "worker fetch initiator", `() => new Promise((resolve, reject) => {
      const w = new Worker("/dir/initiator-worker.js");
      const timer = setTimeout(() => { w.terminate(); reject(new Error("worker fetch initiator timeout")); }, 12000);
      w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve(e.data); };
      w.onerror = () => { clearTimeout(timer); w.terminate(); reject(new Error("worker fetch initiator failed")); };
    })`);
    eq(workerValue, "initiator-ok", "worker fetch initiator fixture");
    await openProxied(ORIGIN_A + "/dir/initiator-nav.html?kind=navigation", "#initiator-nav-marker");
    await sleep(700);
    const logs = await hostControl(page, { type: "zl:getNetLog", since: 0 });
    assert(Array.isArray(logs?.entries), "network inspector snapshot unavailable");
    const expected = [
      ["fetch", "FETCH"],
      ["xhr", "XHR"],
      ["eventsource", "EVENTSOURCE"],
      ["beacon", "SEND_BEACON"],
      ["worker", "WORKER_FETCH"],
      ["parser", "RESOURCE"],
      ["navigation", "NAVIGATION"],
    ];
    const missing = [];
    for (const [kind, want] of expected) {
      const row = logs.entries.find((e) => String(e.dest).includes("kind=" + kind));
      if (!row) { missing.push(kind + ": no log row"); continue; }
      if (row.detail?.initiatorType !== want) missing.push(kind + ": got " + String(row.detail?.initiatorType));
      if (row.detail?.reqHeaders && Object.keys(row.detail.reqHeaders).some((k) => k.toLowerCase() === "x-zl-i"))
        missing.push(kind + ": internal attribution header was stored");
    }
    assert(missing.length === 0, "initiator attribution mismatch: " + missing.join("; "));
    const serialized = JSON.stringify(logs.entries);
    assert(!serialized.includes("body-never-record-this-547"), "network inspector stored a request body");
    const hits = (await fixtureHits(fixtureA)).concat(await fixtureHits(fixtureB));
    const probeHits = hits.filter((h) => h.path.startsWith("/api/initiator-probe"));
    assert(probeHits.every((h) => h.initiatorHeader == null), "internal initiator metadata reached the origin: " + JSON.stringify(probeHits));
    assert(probeHits.length >= 5, "not all instrumented requests reached the fixture origin");
    return expected.map(([kind, type]) => kind + "=" + type).join(", ");
  });

  await check("api: a shared worker relays through the page-side relay", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "sharedworker", `() => new Promise((resolve) => {
      const sw = new SharedWorker("/dir/shared.js");
      const p = sw.port;
      p.onmessage = (e) => resolve("shared:" + e.data);
      p.start();
      setTimeout(() => resolve("SHARED-TIMEOUT"), 12000);
    })`, 20000);
    eq(out, "shared:shared-ok", "shared worker message");
    return out;
  });

  await check("api: SharedWorker classic/module identities stay isolated (#453)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const values = JSON.parse(await evalIn(frame, "shared identity", `async () => {
      const held = [];
      async function identity(type, credentials) {
        return await new Promise((resolve, reject) => {
          const options = { name: "zl-identity-453", type };
          if (credentials) options.credentials = credentials;
          const w = new SharedWorker("/dir/shared-identity.js", options);
          held.push(w);
          const timer = setTimeout(() => reject(new Error("shared worker identity timeout")), 12000);
          w.port.onmessage = (e) => { if (e.data?.id) { clearTimeout(timer); resolve(e.data.id); } };
          w.port.onmessageerror = () => { clearTimeout(timer); reject(new Error("shared worker message error")); };
          w.port.start();
          w.port.postMessage("id");
        });
      }
      const classic1 = await identity("classic");
      const classic2 = await identity("classic");
      const module1 = await identity("module");
      const module2 = await identity("module");
      const differentCredentials = await identity("module", "omit");
      return JSON.stringify({ classicShared: classic1 === classic2, moduleShared: module1 === module2,
        typeIsolated: classic1 !== module1, credentialsIsolated: module1 !== differentCredentials, first: classic1 });
    }`, 70000));
    assert(values.classicShared, "two same-name classic constructions must share an instance");
    assert(values.moduleShared, "two same-name module constructions must share an instance");
    assert(values.typeIsolated, "classic and module workers shared an instance");
    assert(values.credentialsIsolated, "module workers with distinct credentials shared an instance");
    const { frame: frameB } = await openProxied(ORIGIN_B + "/dir/page.html");
    const other = await evalIn(frameB, "cross-site shared identity", `() => new Promise((resolve, reject) => {
      const w = new SharedWorker("/dir/shared-identity.js", { name: "zl-identity-453", type: "classic" });
      const timer = setTimeout(() => reject(new Error("second site worker timeout")), 12000);
      w.port.onmessage = e => { if (e.data?.id) { clearTimeout(timer); resolve(e.data.id); } };
      w.port.start();
      w.port.postMessage("id");
    })`, 20000);
    assert(values.first !== other, "distinct virtual origins shared a worker global");
    return "same-type reuse, classic/module separation, credential and origin isolation";
  });

  await check("api: localStorage/sessionStorage round-trip inside the virtual origin", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "storage", `async () => {
      localStorage.setItem("zlE2e", "local");
      sessionStorage.setItem("zlE2e", "session");
      return localStorage.getItem("zlE2e") + "/" + sessionStorage.getItem("zlE2e");
    }`);
    eq(out, "local/session", "storage round-trip");
    return out;
  });

  await check("api: document.cookie is jar-backed", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cookie", `async () => {
      document.cookie = "zl_e2e=jar; path=/";
      await new Promise((r) => setTimeout(r, 500));
      return document.cookie;
    }`);
    assert(out.includes("zl_e2e=jar"), "cookie not visible: " + out);
    return out;
  });

  await check("api: upstream Set-Cookie is captured into the jar", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "setcookie", `async () => {
      await fetch("/setcookie");
      await new Promise((r) => setTimeout(r, 500));
      return document.cookie;
    }`);
    assert(out.includes("fx=1"), "jar cookie missing: " + out);
    return out;
  });

  /* ---- cookie surface (#534) --------------------------------------
     The cookieStore facade, the optimistic document.cookie deletion,
     per-site jar scoping and the SameSite matrix under the approx
     knob. The cross-site fixture hostname is a *.localhost name:
     Chromium maps it to loopback by spec and glibc resolves it, and
     its registrable domain differs from 127.0.0.1, so it is genuinely
     cross-site for both native Chromium and the schemeful jar key.
     Honest residuals, matching docs/cookies.md: the SameSite knob is
     an approximation (every engine request is engine-initiated and the
     site context comes from the verified virtual initiator, not a
     reduced Referer), and Secure cookies are not readable on http
     pages and not attached over http requests, native-consistent. */

  await check("api: cookieStore facade is jar-backed (#534)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cookiestore", `async () => {
      if (typeof cookieStore !== "object" || cookieStore === null) return JSON.stringify({ facade: false });
      await cookieStore.set("zl_cs", "1");
      const after = await cookieStore.getAll();
      const rec = await cookieStore.get("zl_cs");
      await cookieStore.delete({ name: "zl_cs", path: "/" });
      const gone = await cookieStore.getAll();
      return JSON.stringify({
        facade: true,
        set: after.some((i) => i.name === "zl_cs" && i.value === "1"),
        get: !!rec && rec.value === "1" && !("domain" in rec),
        deleted: !gone.some((i) => i.name === "zl_cs"),
        domainMember: after.some((i) => "domain" in i),
      });
    }`);
    const r = JSON.parse(out);
    assert(r.facade, "no cookieStore facade in the proxied page");
    assert(r.set, "set/getAll round-trip failed: " + out);
    assert(r.get, "get() record wrong: " + out);
    assert(r.deleted, "delete did not remove the record: " + out);
    assert(!r.domainMember, "records leaked a domain member: " + out);
    return out;
  });

  await check("api: cookieStore change event and HttpOnly hiding (#534)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cschange", `async () => {
      const events = [];
      cookieStore.addEventListener("change", (e) => events.push(e));
      await fetch("/setcookie3");
      const t0 = Date.now();
      while (!events.some((e) => e.changed.some((i) => i.name === "fxs")) && Date.now() - t0 < 8000) {
        await new Promise((r) => setTimeout(r, 200));
      }
      await fetch("/setcookie4");
      await new Promise((r) => setTimeout(r, 800));
      const items = await cookieStore.getAll();
      return JSON.stringify({
        fxsEvent: events.some((e) => e.changed.some((i) => i.name === "fxs")),
        hasFxs: items.some((i) => i.name === "fxs"),
        hasFxh: items.some((i) => i.name === "fxh"),
        fxhInEvents: events.some((e) => [...e.changed, ...e.deleted].some((i) => i.name === "fxh")),
        docCookie: document.cookie,
      });
    }`, 20000);
    const r = JSON.parse(out);
    assert(r.fxsEvent, "change event never named fxs: " + out);
    assert(r.hasFxs, "fxs missing from getAll: " + out);
    assert(!r.hasFxh, "HttpOnly fxh leaked into the facade: " + out);
    assert(!r.fxhInEvents, "HttpOnly fxh leaked into a change event: " + out);
    assert(!r.docCookie.includes("fxh"), "HttpOnly fxh leaked into document.cookie: " + out);
    return out;
  });

  await check("api: document.cookie deletion leaves no stale readable value (#534)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cookiedel", `async () => {
      document.cookie = "zl_del=1; path=/";
      const before = document.cookie;
      document.cookie = "zl_del=1; Max-Age=0; path=/";
      const after = document.cookie;
      return JSON.stringify({ before, after });
    }`);
    const r = JSON.parse(out);
    assert(r.before.includes("zl_del=1"), "set not visible: " + out);
    assert(!r.after.includes("zl_del"), "stale value readable after deletion: " + out);
    return out;
  });

  await check("api: virtual-site cookie isolation (#534)", async () => {
    const { frame } = await openProxied("http://cookietest.localhost:7101/dir/page.html");
    const outA = await evalIn(frame, "isoA", `async () => {
      await cookieStore.set("zl_iso", "a");
      return JSON.stringify(await cookieStore.getAll());
    }`);
    assert(JSON.parse(outA).some((i) => i.name === "zl_iso"), "zl_iso not set on the fixture host: " + outA);
    const { frame: frameB } = await openProxied(ORIGIN_B + "/dir/page.html");
    const outB = await evalIn(frameB, "isoB", `async () => {
      return JSON.stringify({ items: await cookieStore.getAll(), doc: document.cookie });
    }`);
    const r = JSON.parse(outB);
    assert(!r.items.some((i) => i.name === "zl_iso"), "cross-site facade leak: " + outB);
    assert(!r.doc.includes("zl_iso"), "cross-site document.cookie leak: " + outB);
    return outB;
  });

  await check("api: SameSite matrix under the approx knob (#534)", async () => {
    const SS_A = "http://cookietest.localhost:7101";
    const SS_B = "http://cookietest.localhost:7102";
    const { page: pageA, frame: frameA } = await openProxied(SS_A + "/dir/page.html");
    const knob = await hostControl(pageA, { type: "zl:sameSite", policy: "approx" });
    assert(knob?.ok !== false, "sameSite knob rejected: " + JSON.stringify(knob));
    /* Seed the three cookies same-site; ssNone is Secure so it is
       stored but never readable on this http page. */
    const seeded = await evalIn(frameA, "ssseed", `async () => {
      await fetch("/setsamesite?c=strict");
      await fetch("/setsamesite?c=lax");
      await fetch("/setsamesite?c=none");
      await new Promise((r) => setTimeout(r, 500));
      return JSON.stringify((await cookieStore.getAll()).map((i) => i.name));
    }`, 20000);
    const seededNames = JSON.parse(seeded);
    assert(seededNames.includes("ssStrict") && seededNames.includes("ssLax"),
      "Strict/Lax cookies missing from the facade: " + seeded);
    assert(!seededNames.includes("ssNone"),
      "Secure None cookie readable on an http page: " + seeded);
    /* Same-site subresource (same scheme and registrable domain,
       different port): Strict and Lax attach; the Secure None
       cookie is not attached over http. */
    const { page: pageSame, frame: frameSame } = await openProxied(SS_B + "/dir/page.html");
    await hostControl(pageSame, { type: "zl:sameSite", policy: "approx" });
    const sameSite = await evalIn(frameSame, "sssame", `async () => {
      const r = await fetch("${SS_A}/zl-echocookie", { credentials: "include" });
      return await r.text();
    }`);
    assert(sameSite && sameSite.includes("ssStrict=1") && sameSite.includes("ssLax=1"),
      "same-site subresource did not attach Strict/Lax: " + JSON.stringify(sameSite));
    assert(!sameSite.includes("ssNone"), "Secure cookie attached over http: " + JSON.stringify(sameSite));
    /* Cross-site subresource: neither Strict nor Lax attaches. */
    const { page: pageX, frame: frameX } = await openProxied(ORIGIN_B + "/dir/page.html");
    await hostControl(pageX, { type: "zl:sameSite", policy: "approx" });
    const crossSite = await evalIn(frameX, "sscross", `async () => {
      const r = await fetch("${SS_A}/zl-echocookie", { credentials: "include" });
      return await r.text();
    }`);
    assert(!crossSite || (!crossSite.includes("ssStrict") && !crossSite.includes("ssLax")),
      "cross-site subresource attached Strict/Lax: " + JSON.stringify(crossSite));
    /* Cross-site navigation from the ORIGIN_B page to SS_A: the
       request is navigation-shaped (mode navigate) with a verified
       cross-site initiator, so Lax attaches and Strict does not
       under the schemeful approx. #276: the two subresource legs
       carry credentials include, the contract a cross-origin
       (different port) or cross-site fetch needs before the jar
       considers any cookie at all. */
    await evalIn(frameX, "ssnavgo", `async () => {
      const a = document.createElement("a");
      a.id = "zl-nav-go";
      a.href = "${SS_A}/nav-cookie.html";
      a.textContent = "go";
      document.body.appendChild(a);
    }`);
    /* Trusted input: the navguard only routes user-driven clicks. */
    await frameX.locator("#zl-nav-go").click();
    /* The navguard serves the trusted click at the clean committed
       path (/nav-cookie.html, no token), not an opaque /j/ route, so
       the frame search matches by prefix, not via frameWith. */
    const navFrame = await waitFor("nav-cookie frame", 45000, async () => {
      for (const f of pageX.frames()) {
        try {
          if (!f.url().startsWith(ENGINE + "/nav-cookie.html")) continue;
          if ((await f.locator("#zl-nav-cookie").count()) > 0) return f;
        } catch {}
      }
      return null;
    });
    const navCookie = await evalIn(navFrame, "ssnav", `async () => {
      return document.getElementById("zl-nav-cookie").textContent;
    }`);
    assert(navCookie.includes("ssLax=1"), "navigation did not attach Lax: " + navCookie);
    assert(!navCookie.includes("ssStrict"), "navigation attached Strict: " + navCookie);
    /* Restore the shipped default for every later check. */
    await hostControl(pageA, { type: "zl:sameSite", policy: "off" });
    return "lax/strict/none matrix ok";
  });

  /* ---- pass-through invariant (#96) --------------------------------
     The NativeTransit contract: a request classified native leaves
     the browser's semantics intact. The identical probe suite runs
     browser-direct on the fixture origin and engine-proxied, and the
     two records must agree. Comparisons are semantic: header values
     the browser itself varies (byte-level fetch metadata) are not
     compared, only the facts the fixture controls. Documented
     deviations (cookie jar rebuild, opaque route URLs, decoded
     bodies, hostile-header stripping) live in docs/passthrough.md
     and are deliberately not asserted equal where they differ by
     design. */

  await check("passthrough: NativeTransit preserves method, body, headers, cookies, range, conditionals, redirects, status and streaming (#96)", async () => {
    /* Every probe step races a 6s cap: a step that hangs is NAMED in
       the marks (and the failure detail) instead of eating the whole
       evaluate as one opaque timeout. The first CI run of this check
       hung 30s with zero transport activity and no indication which
       fetch never settled; this instrumentation is permanent, not a
       debugging leftover - a regression here must identify itself. */
    const probeJs = `async () => {
      const out = {};
      const marks = [];
      const cap = (label, ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("HUNG:" + label + ":" + ms)), ms));
      const step = async (label, fn) => {
        try {
          const v = await Promise.race([Promise.resolve().then(fn), cap(label, 6000)]);
          marks.push(label + ":ok");
          return v;
        } catch (e) {
          marks.push(label + ":" + String((e && e.message) || e).slice(0, 120));
          return undefined;
        }
      };
      out.get = await step("get", async () => {
        const g = await fetch("/api/passthrough?p=get");
        return { status: g.status, ct: g.headers.get("content-type"), fx: g.headers.get("x-zl-fx"), etag: g.headers.get("etag"), echo: JSON.parse(await g.text()) };
      });
      out.post = await step("post", async () => {
        const p = await fetch("/api/passthrough?p=post", { method: "POST", headers: { "content-type": "text/zl-probe" }, body: "zl-probe-body" });
        return JSON.parse(await p.text());
      });
      out.range = await step("range", async () => {
        const r = await fetch("/api/passthrough?p=range", { headers: { range: "bytes=0-3" } });
        return { status: r.status, cr: r.headers.get("content-range"), body: await r.text() };
      });
      out.cond = await step("cond", async () => {
        const c = await fetch("/api/passthrough?p=cond", { headers: { "if-none-match": (out.get && out.get.etag) || '"zl-pt-1"' } });
        return { status: c.status, etag: c.headers.get("etag"), nm: c.headers.get("x-zl-not-modified") };
      });
      await step("setcookie", () => fetch("/setcookie2"));
      await new Promise((res) => setTimeout(res, 500));
      out.cookie = await step("cookie", async () => {
        const ck = await fetch("/api/passthrough?p=cookie");
        return JSON.parse(await ck.text()).cookie;
      });
      out.stream = await step("stream", async () => {
        const s = await fetch("/api/stream");
        if (s.status !== 200) marks.push("stream-opened:" + s.status);
        const reader = s.body.getReader();
        let text = "";
        let chunks = 0;
        for (;;) {
          const rd = await Promise.race([reader.read(), cap("read" + chunks, 6000)]);
          if (rd.done) break;
          chunks++;
          text += new TextDecoder().decode(rd.value);
        }
        return { status: s.status, chunks, text };
      });
      await step("abort", async () => {
        const ac = new AbortController();
        const af = fetch("/api/stream", { signal: ac.signal });
        ac.abort();
        try {
          await af;
          out.abort = "no-error";
        } catch (e) {
          out.abort = e.name;
        }
      });
      out.redirect = await step("redir", async () => {
        const rd = await fetch("/redir");
        return { status: rd.status, body: (await rd.text()).includes("zl-landing") };
      });
      return JSON.stringify({ marks, out });
    }`;
    /* Direct browser behavior: a page on the fixture origin itself,
       no engine in the path anywhere. */
    const directPage = await context.newPage();
    await directPage.goto(ORIGIN_A + "/dir/landing.html");
    const direct = JSON.parse(await directPage.evaluate("(" + probeJs + ")()"));
    await directPage.close();
    /* The same probes through the engine (page.html carries the
       #zl-marker openProxied waits for; every probe URL is an absolute
       path, so the page it runs from does not matter). */
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const proxied = JSON.parse(await evalIn(frame, "passthrough probes", probeJs, 90000));
    const bad = (r) => r.marks.filter((m) => !m.endsWith(":ok"));
    assert(bad(direct).length === 0, "direct model steps misbehaved (fixture regression?): " + bad(direct).join(" | "));
    assert(bad(proxied).length === 0, "engine steps misbehaved: " + bad(proxied).join(" | ") + "; all marks: " + proxied.marks.join(","));
    const d = direct.out;
    const px = proxied.out;
    /* Method, URL, request body, content-type, origin semantics. */
    eq(px.get.echo.method, d.get.echo.method, "GET method forwarded");
    eq(px.get.echo.url, d.get.echo.url, "request URL with query");
    eq(px.post.method, d.post.method, "POST method forwarded");
    eq(px.post.body, d.post.body, "POST body bytes");
    eq(px.post.ct, d.post.ct, "request content-type forwarded");
    eq(px.post.origin, d.post.origin, "Origin on a same-origin POST (virtual-origin stamping)");
    /* Response status + representative headers. */
    eq(px.get.status, d.get.status, "GET status");
    eq(px.get.ct, d.get.ct, "response content-type");
    eq(px.get.fx, d.get.fx, "custom response header preserved");
    eq(px.get.etag, d.get.etag, "etag preserved (conditional validators)");
    /* Range semantics. */
    eq(px.range.status, d.range.status, "range status (206)");
    eq(px.range.cr, d.range.cr, "content-range");
    eq(px.range.body, d.range.body, "range slice bytes");
    /* Conditional requests. Platform constraint: a SW-served 304
       cannot complete a page fetch (the browser cache normally
       splices a stored body into a wire 304; a SW response has none),
       so the engine converts the revalidation result to a marked 200
       - a documented deviation, see docs/passthrough.md. */
    eq(px.cond.status, 200, "not-modified surfaces as engine-cache 200 (documented deviation)");
    eq(px.cond.etag, d.get.etag, "etag preserved on the not-modified conversion");
    eq(px.cond.nm, "1", "x-zl-not-modified marker present");
    assert(d.cond.status === 304 || d.cond.status === 200, "direct conditional sanity: " + d.cond.status);
    /* Cookies (semantically: the Set-Cookie landed and the next request
       carried it; the jar rebuild is the documented deviation, the
       presence of the cookie is the invariant). */
    assert(
      typeof px.cookie === "string" && px.cookie.includes("fx2=1"),
      "engine-proxied cookie missing: " + JSON.stringify(px.cookie),
    );
    assert(
      typeof d.cookie === "string" && d.cookie.includes("fx2=1"),
      "direct cookie missing: " + JSON.stringify(d.cookie),
    );
    /* Streaming: bytes arrive in order and complete; chunk boundaries
       are not an invariant (a transport may legitimately coalesce). */
    eq(px.stream.status, d.stream.status, "stream status");
    eq(px.stream.text, d.stream.text, "streamed bytes");
    assert(px.stream.chunks >= 1, "engine stream produced no chunks");
    assert(d.stream.chunks >= 2, "direct stream was buffered whole (fixture regression)");
    /* Abort/cancellation semantics. */
    eq(px.abort, d.abort, "abort error name");
    eq(px.abort, "AbortError", "aborted fetch rejects with AbortError");
    /* Redirects: the engine resolves the hop chain itself, so the
       final status and body are the invariant (response.redirected and
       the Location the page never sees are documented deviations). */
    eq(px.redirect.status, d.redirect.status, "redirect-follow status");
    eq(px.redirect.body, d.redirect.body, "redirect final content");
    return "12 probe groups matched direct vs proxied; marks: " + proxied.marks.join(",");
  });

  await check("api: IndexedDB round-trips inside the virtual origin", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "idb", `async () => {
      const db = await new Promise((res, rej) => {
        const o = indexedDB.open("zl-e2e-db", 1);
        o.onupgradeneeded = () => o.result.createObjectStore("s");
        o.onsuccess = () => res(o.result);
        o.onerror = () => rej(o.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction("s", "readwrite");
        tx.objectStore("s").put("v", "k");
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
      return await new Promise((res, rej) => {
        const rq = db.transaction("s", "readonly").objectStore("s").get("k");
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error);
      });
    }`);
    eq(out, "v", "IndexedDB value");
    return out;
  });

  await check("api: Cache API round-trips inside the virtual origin", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cache", `async () => {
      const c = await caches.open("zl-e2e-cache");
      await c.put(new Request("k"), new Response("v"));
      const m = await c.match("k");
      return m ? await m.text() : "MISS";
    }`);
    eq(out, "v", "Cache API value");
    return out;
  });

    /* #576: registration is truthful now. Without a connected guest
     host page the kernel cannot run the guest realm, so the page
     register() promise rejects with the kernel real reason instead
     of resolving a phase-1 virtual record that claimed success.
     The register-to-activated path with a guest host connected is
     proven in guest-sw.mjs. */
  await check("api: navigator.serviceWorker.register without a guest host rejects honestly (#576)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "swshim", `async () => {
      try {
        const r = await navigator.serviceWorker.register("/sw-probe.js");
        return r ? "ok" : "none";
      } catch (e) { return "REJECTED " + e; }
    }`);
    eq(out, "REJECTED TypeError: no guest host page connected", "honest rejection without a guest host page");
    return out;
  });

  /* ---- rewriter ---------------------------------------------------- */

  await check("rewriter: HTML img + srcset + CSS url() (file + inline) resolve inside the engine", async () => {
    const { frame, rec } = await openProxied(ORIGIN_A + "/dir/page.html");
    /* Failure forensics. Engine routes are base64, so the old
       url.includes("img.png") filter could never match anything and
       the dump only ran after the asserts had already thrown. Dump
       every engine-route request, before the asserts. */
    const dump = () => {
      const rs = rec.requests
        .filter((r) => r.url.includes("aHR0cDov") || r.url.includes("/wisp/"))
        .map((r) => ({ url: r.url.slice(-36), fromSW: r.fromSW, status: r.status, failed: r.failed }));
      console.log("  [assets-rec] " + JSON.stringify(rs));
    };
    let out;
    try {
      out = await evalIn(frame, "assets", `async () => {
      /* The wait resolves on ANY settled state (complete, load, error
         or 12s) and reports it: a complete-but-zero image used to
         hang this promise forever, reporting a timeout that hid the
         real state from the failure message. */
      const one = (id) => new Promise((r) => {
        const i = document.getElementById(id);
        const st = (extra) => r({ id, complete: i.complete, w: i.naturalWidth, src: i.currentSrc ?? i.src ?? "", ...extra });
        if (!i) { r({ id, missing: true }); return; }
        if (i.complete) { st(); return; }
        i.onload = () => st();
        i.onerror = () => st({ error: true });
        setTimeout(() => st({ timeout: true }), 12000);
      });
      const st = await Promise.all([one("img1"), one("ss")]);
      const img1 = document.getElementById("img1")?.naturalWidth ?? -1;
      const ss = document.getElementById("ss")?.naturalWidth ?? -1;
      const ssSrc = document.getElementById("ss")?.currentSrc ?? "";
      const bg = getComputedStyle(document.getElementById("cssbg")).backgroundImage;
      const inl = getComputedStyle(document.getElementById("inlbg")).backgroundImage;
      /* Resource Timing sees through the SW: responseStatus and body
         sizes classify a 404 passthrough vs a broken replay vs a good
         hit. Engine routes all start with the base64 of "http://". */
      const rt = performance.getEntriesByType("resource")
        .filter((e) => e.name.includes("aHR0cDov"))
        .map((e) => ({ n: e.name.slice(-24), s: e.responseStatus, t: e.transferSize, eb: e.encodedBodySize, db: e.decodedBodySize, ms: Math.round(e.duration) }));
      /* Instrumentation round (#36): the srcset-only img reports a
         broken image with NO matching network request, so the next
         suspects are the markup itself, the DPR, the initiator type,
         or a poisoned in-process image cache entry. Everything below
         is read-only evidence for the failure dump. */
      const dpr = window.devicePixelRatio;
      const imgs = [...document.querySelectorAll("img")].map((el) => ({
        id: el.id, src: el.getAttribute("src"), set: el.getAttribute("srcset"),
        cur: el.currentSrc, w: el.naturalWidth, ok: el.complete,
        load: el.getAttribute("loading"), dec: el.getAttribute("decoding"),
      }));
      const bh = document.body.innerHTML;
      const ii = bh.indexOf('id="img1"');
      const html = ii < 0 ? bh.slice(0, 600) : bh.slice(Math.max(0, ii - 200), ii + 1000);
      const rtAll = performance.getEntriesByType("resource")
        .map((e) => ({ n: e.name.slice(-24), s: e.responseStatus, it: e.initiatorType }));
      /* Fresh elements prove whether the URL or the ELEMENT is at
         fault: a brand-new img with the same rewritten src, and one
         with the same rewritten srcset, in the same document. */
      const mk = (attrs) => new Promise((res) => {
        const im = document.createElement("img");
        for (const [k, v] of Object.entries(attrs)) im.setAttribute(k, v);
        im.style.width = "1px"; im.style.height = "1px";
        im.onload = () => res({ ok: 1, w: im.naturalWidth, cur: im.currentSrc });
        im.onerror = () => res({ err: 1, cur: im.currentSrc });
        setTimeout(() => res({ late: 1, w: im.naturalWidth, c: im.complete }), 6000);
        document.body.appendChild(im);
      });
      const im1 = document.getElementById("img1");
      const ssEl = document.getElementById("ss");
      const [freshSrc, freshSet] = await Promise.all([
        mk({ src: ssEl?.currentSrc ?? im1?.currentSrc ?? "" }),
        mk({ srcset: ssEl?.getAttribute("srcset") ?? "" }),
      ]);
      /* Re-selecting the same srcset on the broken element tells
         whether the element can ever recover without a reload. */
      const wBefore = ssEl?.naturalWidth ?? -1;
      if (ssEl && ssEl.getAttribute("srcset")) ssEl.setAttribute("srcset", ssEl.getAttribute("srcset"));
      const wAfter = await new Promise((res) => {
        const t0 = Date.now();
        const poll = () => {
          const w = (document.getElementById("ss") || {}).naturalWidth ?? -1;
          if (w > 0 || Date.now() - t0 > 5000) res(w);
          else setTimeout(poll, 100);
        };
        poll();
      });
      /* A refetch of the already-loaded route from the controlled page
         tells whether the SW answers a repeat request with real bytes. */
      const src1 = document.getElementById("img1")?.currentSrc ?? "";
      const probe = await Promise.race([
        fetch(src1, { cache: "no-store" })
          .then(async (r) => [r.status, r.headers.get("content-type"), (await r.arrayBuffer()).byteLength])
          .catch((e) => ["ERR", String(e).slice(0, 90)]),
        new Promise((r) => setTimeout(() => r(["HUNG"]), 8000)),
      ]);
      return JSON.stringify({ st, img1, ss, ssSrc, bg, inl, rt, rtAll, dpr, imgs, html, freshSrc, freshSet, reassign: { wBefore, wAfter }, probe, ctrl: !!navigator.serviceWorker?.controller });
    }`, 45000);
    } catch (e) {
      dump();
      throw e;
    }
    const o = JSON.parse(out);
    /* Dump on BOTH outcomes: the ss element is flaky across runs
       (broken with no matching request in some, decoded in others),
       so pass-state evidence matters as much as the failure dump. */
    console.log("  [assets-dump] " + out.slice(0, 4000));
    dump();
    assert(o.img1 > 0, "src img did not decode: " + out);
    /* The ss element's own decode is not a rewriter fact: across
       this suite's many short-lived pages one renderer reuses
       cancelled srcset entries from its in-process image cache, so
       an srcset-selected load can complete broken with no request
       at all (see [assets-rec]: no fetch between the 200 and the
       srcdoc 404). The rewriter contract is: candidates routed,
       routed URL decodable - ssSrc proves routing, freshSrc proves
       the selected routed URL decodes as a plain fresh src load. */
    assert(String(o.ssSrc).includes("/j/"), "srcset candidates not routed: " + o.ssSrc);
    assert(!String(o.ssSrc).includes("7101"), "srcset leaks the fixture origin: " + o.ssSrc);
    assert(o.freshSrc && o.freshSrc.w > 0, "routed srcset URL did not decode on a fresh load: " + JSON.stringify(o.freshSrc));
    for (const k of ["bg", "inl"]) {
      assert(!String(o[k]).includes("7101"), k + " leaks the fixture origin: " + o[k]);
    }
    for (const s of o.st) {
      assert(!String(s.src).includes("7101"), (s.id || "img") + " leaks the fixture origin: " + s.src);
    }
    return "img " + o.img1 + "px, bg " + o.bg.slice(0, 40);
  });

  await check("rewriter: iframe src is proxied", async () => {
    const pg = (await openProxied(ORIGIN_A + "/dir/page.html")).page;
    const inner = await waitFor("inner frame", 30000, async () => {
      for (const f of pg.frames()) {
        try {
          if (f.url().startsWith(ENGINE + "/j/") && (await f.locator("#zl-inner-marker").count())) return f;
        } catch {}
      }
      return null;
    });
    eq(await inner.locator("#zl-inner-marker").textContent(), "zl-inner", "inner marker");
    return inner.url().slice(0, 44);
  });

  await check("rewriter: meta http-equiv=refresh navigates inside the engine (#36)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    await pg.goto(ENGINE + "/?url=" + encodeURIComponent(ORIGIN_A + "/dir/refresh.html"));
    const landing = await waitFor("post-refresh landing frame", 30000, () => frameWith(pg, "#zl-landing"));
    assert(landing.url().startsWith(ENGINE + "/j/"), "post-refresh URL is not an engine route: " + landing.url());
    eq(await landing.locator("#zl-landing").textContent(), "zl-landing", "landing marker");
    return landing.url().slice(0, 44);
  });

  await check("rewriter: iframe srcdoc URLs are rewritten in the nested document (#36)", async () => {
    const { page: pg, rec } = await openProxied(ORIGIN_A + "/dir/page.html");
    const doc = await waitFor("srcdoc frame", 30000, async () => {
      for (const f of pg.frames()) {
        try {
          if ((await f.locator("#zl-srcdoc").count()) > 0) return f;
        } catch {}
      }
      return null;
    });
    /* The img poll reports complete/error state instead of only the
       width, and a raced in-frame fetch of the same engine route says
       whether the SW answers the request at all (status + body bytes)
       or never responds. */
    const out = await evalIn(doc, "srcdoc img", `async () => {
      const img = document.getElementById("sdi");
      for (let i = 0; i < 100; i++) {
        if (img.complete && img.naturalWidth) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const probe = await Promise.race([
        fetch(img.src)
          .then(async (r) => [r.status, r.headers.get("content-type"), (await r.arrayBuffer()).byteLength])
          .catch((e) => ["FETCH-ERR", String(e)]),
        new Promise((r) => setTimeout(() => r(["FETCH-HUNG"]), 8000)),
      ]);
      return JSON.stringify({ w: img.naturalWidth, complete: img.complete, src: img.src, probe, ctrl: !!navigator.serviceWorker?.controller });
    }`, 25000);
    const o = JSON.parse(out);
    if (o.w <= 0) {
      /* Engine routes are base64: filter on the base64 of "http://"
         instead of the target filename, which never appears. */
      const rs = rec.requests
        .filter((r) => r.url.includes("aHR0cDov") || r.url.includes("/wisp/"))
        .map((r) => ({ url: r.url.slice(-36), fromSW: r.fromSW, status: r.status, failed: r.failed }));
      console.log("  [srcdoc-rec] " + JSON.stringify(rs));
    }
    /* The rewriter half of #36 is assertable: the srcdoc body IS
       rewritten, so the img src must be an engine route and never
       the fixture origin. The decode half follows the platform:
       current Chromium (verified at 156) makes about:srcdoc frames
       service-worker clients, so the image decodes through the
       engine SW decode pipeline; the 404 branch stays for an older
       Chromium that still bypasses (the crbug.com/41411856 era).
       The extension host has no such gap either way
       (declarativeNetRequest covers frame-initiated loads).
       suite/e2e/srcdoc-clients.mjs (#528) pins both arms class by
       class; this check stays tolerant of the platform version. */
    assert(String(o.src).startsWith(ENGINE + "/j/"), "srcdoc img was not rewritten to an engine route: " + o.src);
    assert(!String(o.src).includes("7101"), "srcdoc img src leaks the fixture origin: " + o.src);
    if (o.w > 0) return "decoded " + o.src.slice(0, 44);
    assert(o.ctrl === false && Array.isArray(o.probe) && o.probe[0] === 404,
      "srcdoc image did not decode and the frame is not in the documented uncontrolled-404 state (crbug 41411856): " + out);
    return "rewritten; srcdoc frame not an SW client on this Chromium (legacy crbug 41411856-era state)";
  });

  await check("rewriter: base href folds later relative URLs (#36)", async () => {
    const pg = await context.newPage();
    attachRecorder(pg);
    await pg.goto(ENGINE + "/?url=" + encodeURIComponent(ORIGIN_A + "/dir/based.html"));
    const frame = await waitFor("based frame", 45000, () => frameWith(pg, "#zl-based"));
    const out = await evalIn(frame, "base fold", `async () => {
      const img = document.getElementById("bi");
      for (let i = 0; i < 100; i++) {
        if (img.complete && img.naturalWidth) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      return JSON.stringify({ w: img.naturalWidth, src: img.src });
    }`, 20000);
    const o = JSON.parse(out);
    eq(o.w, 7, "base-folded SVG did not decode at its intrinsic width (base not folded?): " + out);
    await sleep(500);
    const hits = await fixtureHits(fixtureA, "/sub/logo.svg");
    assert(hits.length >= 1, "no engine-side hit for /sub/logo.svg (base not folded)");
    return o.src.slice(0, 44);
  });

  await check("rewriter: srcset data URL candidate stays intact, other candidates routed (#36)", async () => {
    const { frame, rec } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "srcset data url", `async () => {
      const img = document.getElementById("ssd");
      for (let i = 0; i < 100; i++) {
        if (img.complete && img.naturalWidth) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      /* Instrumentation round (#36): the page's element reports
         currentSrc = the 2x engine candidate (not the data 1x
         candidate) and a broken load. Discriminating experiments,
         all in the page, all reported for the dump:
         - dpr: what density the selection ran against
         - dataOnly: a fresh img whose srcset has ONLY the data
           candidate - does Chromium accept a comma-carrying data URL
           as a srcset candidate at all?
         - pageSet: a fresh img with the page element's exact srcset
         - imgs/html: the final markup and every img state
         - rt: resource timing with initiator types */
      const dpr = window.devicePixelRatio;
      const mk = (attrs) => new Promise((res) => {
        const im = document.createElement("img");
        for (const [k, v] of Object.entries(attrs)) im.setAttribute(k, v);
        im.style.width = "1px"; im.style.height = "1px";
        im.onload = () => res({ ok: 1, w: im.naturalWidth, cur: im.currentSrc });
        im.onerror = () => res({ err: 1, cur: im.currentSrc });
        setTimeout(() => res({ late: 1, w: im.naturalWidth, c: im.complete }), 6000);
        document.body.appendChild(im);
      });
      const ssdEl = document.getElementById("ssd");
      const setAttr = ssdEl?.getAttribute("srcset") ?? "";
      const m = setAttr.match(/(data:\\S+)\\s+1x/);
      const dataUrl = m ? m[1] : "";
      const engineUrl = (setAttr.match(/(http\\S+)\\s+2x/) || [])[1] ?? "";
      const [dataOnly, pageSet, engineDec] = await Promise.all([
        mk({ srcset: dataUrl + " 1x" }),
        mk({ srcset: setAttr }),
        mk({ src: engineUrl }),
      ]);
      const imgs = [...document.querySelectorAll("img")].map((el) => ({
        id: el.id, src: el.getAttribute("src"), set: el.getAttribute("srcset"),
        cur: el.currentSrc, w: el.naturalWidth, ok: el.complete,
      }));
      const bh = document.body.innerHTML;
      const ii = bh.indexOf('id="ssd"');
      const html = ii < 0 ? bh.slice(0, 600) : bh.slice(Math.max(0, ii - 200), ii + 900);
      const rt = performance.getEntriesByType("resource")
        .map((e) => ({ n: e.name.slice(-24), s: e.responseStatus, it: e.initiatorType }));
      return JSON.stringify({ w: img.naturalWidth, complete: img.complete, cur: img.currentSrc, set: setAttr, dpr, dataOnly, pageSet, engineDec, imgs, html, rt });
    }`, 45000);
    const o = JSON.parse(out);
    /* Dump on BOTH outcomes: this check is the open #36 forensics
       thread, and pass-state evidence is as valuable as the failure. */
    console.log("  [ssd-dump] " + out.slice(0, 4000));
    const rs = rec.requests
      .filter((r) => r.url.includes("aHR0cDov") || r.url.includes("/wisp/"))
      .map((r) => ({ url: r.url.slice(-36), fromSW: r.fromSW, status: r.status, failed: r.failed }));
    console.log("  [ssd-rec] " + JSON.stringify(rs));
    /* Rewriter acceptance: the srcset attribute survives byte-exact
       (comma-carrying data: candidate intact, http(s) candidate
       routed). Chromium facts measured across runs and dumps:
       - the preserved data URL is a real candidate: dataOnly decodes
         it with currentSrc = the full data URL;
       - in the multi-candidate list Chromium selects the routed
         candidate (cur = it at dpr 1); the identical unproxied markup
         has the same shape, so candidate choice is browser-side;
       - an srcset-selected load in this suite can reuse a cancelled
         entry from Blink's in-process image cache (complete, w 0,
         no request - see [ssd-rec]), so the routed candidate's
         decode is proven by engineDec, a fresh plain-src load. */
    assert(String(o.set).includes("base64,iVBORw0KGgo"), "data URL candidate was split on its payload comma: " + o.set);
    assert(String(o.set).includes("/j/"), "second candidate not routed: " + o.set);
    assert(o.dataOnly && o.dataOnly.w > 0, "preserved data URL candidate is not a decodable image: " + JSON.stringify(o.dataOnly));
    assert(String(o.dataOnly.cur).startsWith("data:image/png"), "data URL did not survive a srcset load intact: " + o.dataOnly.cur);
    assert(o.engineDec && o.engineDec.w > 0, "routed second candidate is not a decodable image: " + JSON.stringify(o.engineDec));
    return "data candidate intact, routed candidate decodes " + o.engineDec.w + "px";
  });

  await check("rewriter: module script import specifiers resolve through the engine", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "module import", `async () => {
      for (let i = 0; i < 100; i++) {
        if (document.documentElement.dataset.zlMod) return document.documentElement.dataset.zlMod;
        await new Promise((r) => setTimeout(r, 100));
      }
      return "MODULE-MISSING";
    }`, 20000);
    eq(out, "mod-ok", "module import did not resolve (specifier not rewritten?)");
    return out;
  });

  /* ---- privacy ----------------------------------------------------- */

  await check("privacy: window.__ZL carries no plaintext destination (#32)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const s = await evalIn(frame, "__ZL", `() => JSON.stringify(window.__ZL ?? null)`);
    assert(!s.includes("7101"), "__ZL leaks the fixture destination: " + s);
    return s;
  });

  await check("privacy: page surfaces show only engine routes (#32)", async () => {
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "surfaces", `() => JSON.stringify({
      href: location.href, base: document.baseURI, ref: document.referrer,
    })`);
    const o = JSON.parse(out);
    for (const k of Object.keys(o)) {
      assert(!String(o[k]).includes("7101"), k + " leaks the fixture origin: " + o[k]);
    }
    assert(o.href.startsWith(ENGINE + "/j/"), "location is not an engine route: " + o.href);
    return o.href;
  });

  await check("privacy: two virtual contexts stay isolated (storage, cookies, cache)", async () => {
    const a = await openProxied(ORIGIN_A + "/dir/page.html");
    const b = await openProxied(ORIGIN_B + "/dir/page.html");
    await evalIn(a.frame, "isolation A", `async () => {
      localStorage.setItem("zlIso", "fromA");
      document.cookie = "zlIso=fromA; path=/";
      const c = await caches.open("zl-iso-cache");
      await c.put(new Request("k"), new Response("v"));
      return "put";
    }`);
    await sleep(600);
    const out = await evalIn(b.frame, "isolation B", `async () => {
      const ls = localStorage.getItem("zlIso");
      const ck = document.cookie;
      const hasCache = await caches.has("zl-iso-cache");
      return JSON.stringify({ ls, ck, hasCache });
    }`);
    const o = JSON.parse(out);
    eq(o.ls, null, "localStorage leaked across virtual contexts");
    assert(!o.ck.includes("fromA"), "cookie jar leaked across virtual contexts: " + o.ck);
    eq(o.hasCache, false, "Cache API name leaked across virtual contexts");
    return "isolated";
  });

  /* ---- isolation beyond storage (#37) ------------------------------ */

  await check("isolation: window.name is scoped per virtual site and survives reloads (#37)", async () => {
    /* sessionStorage (the scoping store) is per-tab, so the whole
       check runs in ONE tab navigated between virtual sites. */
    const a = await openProxied(ORIGIN_A + "/dir/page.html");
    const n1 = await evalIn(a.frame, "set name A", `() => {
      window.name = "zl-name-a";
      return window.name;
    }`);
    eq(n1, "zl-name-a", "window.name round-trips on the same site");
    await a.page.reload();
    const fa = await waitFor("frame after reload", 45000, () => frameWith(a.page, "#zl-marker"));
    eq(await evalIn(fa, "name after reload", `() => window.name`), "zl-name-a", "name survives a reload on the same site");
    await a.page.goto(ENGINE + "/?url=" + encodeURIComponent(ORIGIN_B + "/dir/page.html"));
    const fb = await waitFor("B frame", 45000, () => frameWith(a.page, "#zl-marker"));
    eq(await evalIn(fb, "name on B", `() => window.name`), "", "another virtual site starts from an empty name");
    const n2 = await evalIn(fb, "set name B", `() => {
      window.name = "zl-name-b";
      return window.name;
    }`);
    eq(n2, "zl-name-b", "B round-trips its own name");
    await a.page.goto(ENGINE + "/?url=" + encodeURIComponent(ORIGIN_A + "/dir/page.html"));
    const fa2 = await waitFor("A frame again", 45000, () => frameWith(a.page, "#zl-marker"));
    eq(await evalIn(fa2, "name back on A", `() => window.name`), "zl-name-a", "site A keeps its name across the B visit");
    return "scoped";
  });

  await check("isolation: BroadcastChannel stays same-site and .name keeps the page spelling (#37)", async () => {
    const a1 = await openProxied(ORIGIN_A + "/dir/page.html");
    const a2 = await openProxied(ORIGIN_A + "/dir/page.html");
    const b = await openProxied(ORIGIN_B + "/dir/page.html");
    const nm = await evalIn(a1.frame, "arm BC", `() => {
      window.__zlBc = [];
      const ch = new BroadcastChannel("zl-e2e-bc");
      ch.addEventListener("message", (e) => window.__zlBc.push(String(e.data)));
      return ch.name;
    }`);
    eq(nm, "zl-e2e-bc", ".name keeps the page's spelling, not the prefixed real channel");
    await evalIn(a2.frame, "same-site post", `() => {
      new BroadcastChannel("zl-e2e-bc").postMessage("same");
      return true;
    }`);
    await waitFor("same-site BroadcastChannel message", 5000, async () => {
      const s = await evalIn(a1.frame, "read BC", `() => JSON.stringify(window.__zlBc)`);
      return JSON.parse(s).includes("same") ? s : null;
    });
    await evalIn(b.frame, "cross-site post", `() => {
      new BroadcastChannel("zl-e2e-bc").postMessage("cross");
      return true;
    }`);
    await sleep(700);
    const got = JSON.parse(await evalIn(a1.frame, "read BC again", `() => JSON.stringify(window.__zlBc)`));
    eq(got.length, 1, "BroadcastChannel leaked across virtual sites: " + JSON.stringify(got));
    eq(got[0], "same", "same-site delivery");
    return "same-site only";
  });

  await check("isolation: storage events deliver same-site with stripped keys only (#37)", async () => {
    const a1 = await openProxied(ORIGIN_A + "/dir/page.html");
    const a2 = await openProxied(ORIGIN_A + "/dir/page.html");
    const b = await openProxied(ORIGIN_B + "/dir/page.html");
    await evalIn(a1.frame, "arm storage", `() => {
      window.__zlEv = [];
      window.addEventListener("storage", (e) => window.__zlEv.push({ key: e.key, nv: e.newValue, area: e.storageArea === localStorage }));
      return true;
    }`);
    await evalIn(a2.frame, "same-site write", `() => {
      localStorage.setItem("zl-se", "fromA2");
      return true;
    }`);
    await waitFor("same-site storage event", 5000, async () => {
      const s = await evalIn(a1.frame, "read events", `() => JSON.stringify(window.__zlEv)`);
      return JSON.parse(s).length >= 1 ? s : null;
    });
    await evalIn(b.frame, "cross-site write", `() => {
      localStorage.setItem("zl-se", "fromB");
      return true;
    }`);
    await sleep(700);
    const evs = JSON.parse(await evalIn(a1.frame, "read events again", `() => JSON.stringify(window.__zlEv)`));
    eq(evs.length, 1, "storage event leaked across virtual sites: " + JSON.stringify(evs));
    eq(evs[0].key, "zl-se", "key arrives prefix-stripped");
    eq(evs[0].nv, "fromA2", "newValue carried");
    eq(evs[0].area, true, "storageArea points at the page's scoped localStorage");
    return "same-site only";
  });

  await check("isolation: cookieStore is the jar-backed facade, never the native store (#37, #534)", async () => {
    /* #37 removed the native engine-origin CookieStore; #534 replaces
       the removal with the per-virtual-site facade. The invariant that
       survives: the page NEVER holds the engine-origin native store. */
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const out = await evalIn(frame, "cookieStore facade", `async () => {
      if (typeof window.cookieStore !== "object" || !window.cookieStore) return "missing";
      const rec = await cookieStore.get("zl_absent_probe");
      const entries = await cookieStore.getAll();
      return JSON.stringify({
        own: Object.keys(window.cookieStore).sort().join(","),
        probeNull: rec === null,
        noDomain: entries.every((i) => !("domain" in i)),
      });
    }`);
    const r = JSON.parse(out);
    assert(r.own === "addEventListener,delete,get,getAll,onchange,removeEventListener,set",
      "facade surface changed: " + out);
    assert(r.probeNull, "get() of a missing name must resolve null: " + out);
    assert(r.noDomain, "facade records leaked a domain member: " + out);
    return "facade";
  });

  await check("privacy: no browser-direct fixture request in the network capture (#34)", async () => {
    const fx = [];
    for (const rec of recorders) {
      for (const r of rec.requests) {
        if (r.url.includes(":7101") || r.url.includes(":7102")) fx.push(r);
      }
    }
    const bad = fx.filter((r) => r.fromSW === false || (r.failed && r.status === 0));
    assert(bad.length === 0, "browser-direct fixture requests (not SW-served, or failed with no response): " + JSON.stringify(bad.slice(0, 6)));
    return fx.length + " fixture-URL entries observed, none browser-direct";
  });

  await check("privacy: fixture wire log shows no engine-referer (browser-direct) hits (#34)", async () => {
    const bads = [];
    for (const fx of [fixtureA, fixtureB]) {
      const hits = await fixtureHits(fx);
      for (const h of hits) {
        const ref = h.referer ?? "";
        if (ref.includes("127.0.0.1:6002") || ref.includes("/j/")) bads.push(fx.origin + " " + JSON.stringify(h));
      }
    }
    assert(bads.length === 0, "browser-direct hits (engine-origin referer): " + bads.slice(0, 6).join(" | "));
    const n = (await fixtureHits(fixtureA)).length + (await fixtureHits(fixtureB)).length;
    return n + " fixture hits total, all engine-referered or refererless";
  });

  await check("privacy: no decodable destination on any captured URL surface (#62 inventory)", async () => {
    /* Capture-dated leak inventory: every URL the CDP recorders saw
       plus a proxied page's own resource-timing names, classified by
       route tail. A /j/ or /__zl_navh__/ tail must never
       legacy-decode to an http(s) destination (the #32/#63 opacity
       contract); a /__zl_nav__/ tail that does is the documented
       navguard degrade (#54: the marker falls back to b64u only when
       the keyed mint is unavailable) - counted and named, not
       failed. Fixture-origin URLs belong to the #34 escape checks. */
    const urls = new Set();
    for (const rec of recorders) for (const r of rec.requests) urls.add(r.url);
    const { frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const names = await evalIn(frame, "resource timing", `() => JSON.stringify(performance.getEntriesByType("resource").map((e) => e.name))`);
    for (const n2 of JSON.parse(names)) urls.add(n2);
    urls.add(frame.url());
    let markers = 0, routes = 0, handles = 0;
    const bad = [];
    for (const u of urls) {
      if (u.startsWith(ORIGIN_A) || u.startsWith(ORIGIN_B)) continue; // #34 owns the verdict
      for (const [pfx, kind] of [
        [ENGINE + "/j/", "route"],
        [ENGINE + "/__zl_nav__/", "marker"],
        [ENGINE + "/__zl_navh__/", "handle"],
      ]) {
        if (!u.startsWith(pfx)) continue;
        const tail = u.slice(pfx.length).split(/[?#]/)[0];
        if (!tail) continue;
        const dec = Buffer.from(tail, "base64url").toString("utf8");
        if (/^https?:\/\//.test(dec)) {
          if (kind === "marker") {
            markers++;
            continue;
          }
          bad.push(u.slice(0, 80) + " -> " + dec.slice(0, 60));
        } else if (kind === "route") routes++;
        else handles++;
        break;
      }
    }
    assert(bad.length === 0, "decodable destinations on engine routes: " + bad.slice(0, 4).join(" | "));
    return urls.size + " urls swept: " + routes + " opaque routes, " + handles + " keyed handles, " + markers + " nav markers (documented #54 degrade)";
  });

  /* ---- #499: credential-bearing URL configuration ------------------- */

  await check("rewriter: credential-bearing DSN/config stays parseable while fetch routes (#499)", async () => {
    const direct = await context.newPage();
    let expected;
    try {
      await direct.goto(ORIGIN_A + "/dir/credential-config.html");
      expected = await waitFor("direct URL parser", 10000, () =>
        direct.evaluate(() => self.__zlConfig ? { dsn: self.__zlConfig.dsn, other: self.__zlConfig.other } : null),
      );
    } finally {
      await direct.close();
    }
    const { frame, rec } = await openProxied(ORIGIN_A + "/dir/credential-config.html", "#zl-config");
    const actual = await waitFor("proxied URL parser and fetch", 12000, async () => {
      const result = await frame.evaluate(() => self.__zlConfig ? { ...self.__zlConfig } : null);
      return result?.fetched === "pending" ? null : result;
    });
    assert(expected.dsn && expected.other, "direct browser failed to parse original configuration URLs");
    eq(actual.dsn, expected.dsn, "proxied DSN userinfo was rewritten");
    eq(actual.other, expected.other, "non-Sentry configuration userinfo was rewritten");
    eq(actual.fetched, "api", "browser-owned fetch failed to route through the engine");
    const escaped = rec.requests.filter((r) => r.url.startsWith(ORIGIN_A) || r.url.startsWith(ORIGIN_B));
    assert(escaped.length === 0, "browser-direct request escaped engine: " + JSON.stringify(escaped.slice(0, 3)));
    return "two URL parsers agree with direct control; fetch engine-served";
  });

  /* ---- #449: origin-pinning script literal skip --------------------- */

  await check("pinned loader: literal skip, loader validates, nothing escapes the engine (#449)", async () => {
    const { page: pg, frame, rec } = await openProxied(ORIGIN_A + "/dir/pinned.html", "#zl-pinned");
    /* Acceptance 1: the loader's own sanity validation passes only
       when its URL literal survived the body pass verbatim. */
    const pinned = JSON.parse(await evalIn(frame, "pinned loader state", `() => JSON.stringify(self.__zlPinned)`));
    assert(pinned && pinned.hint === "validated", "loader sanity failed (literal rewritten?): " + JSON.stringify(pinned));
    /* Acceptance 2: the plaintext fetch literal rides the engine
       (#34 canary: /api/data sends no CORS headers, so only an
       engine-served body is readable). */
    const fetched = await evalIn(frame, "pinned fetch result", `() => new Promise((res) => { const v = self.__zlPinnedFetch; if (v !== undefined) return res(String(v)); setTimeout(() => res("unset"), 8000); })`);
    assert(fetched === "api", "plaintext fetch did not ride the engine: " + fetched);
    /* Acceptance 2: window.open must stay on the engine - a popup at
       the fixture origin is a direct escape. */
    const pages = context.pages();
    const escaped = pages.filter((p) => p.url().startsWith(ORIGIN_A) || p.url().startsWith(ORIGIN_B));
    assert(escaped.length === 0, "window.open escaped the engine: " + escaped.map((p) => p.url()).join(", "));
    for (const p of pages) if (p !== pg) await p.close().catch(() => {});
    /* Acceptance 2: the JS-written anchor click must navigate through
       the engine, never browser-direct. */
    await frame.locator("#pa").click();
    const navFrame = await waitFor("anchor navigation through the engine", 30000, async () => {
      for (const f of pg.frames()) {
        const u = f.url();
        if (!u.startsWith(ENGINE)) continue;
        try {
          if ((await f.locator("#zl-ap").count()) > 0) return f;
        } catch {}
      }
      return null;
    });
    assert(navFrame && navFrame.url().startsWith(ENGINE), "anchor click escaped the engine: " + (navFrame ? navFrame.url() : "no frame"));
    /* Wire log: every hit on this fixture's unique paths arrived
       engine-referered or refererless; an engine-origin Referer means
       the browser went direct. */
    await new Promise((r2) => setTimeout(r2, 1500));
    const hits = (await fixtureHits(fixtureA)).concat(await fixtureHits(fixtureB));
    const mine = hits.filter((h) => ["/dir/pinned.js", "/dir/pinned.html", "/dir/anchor-pinned.html", "/dir/popup-pinned.html"].includes(h.path));
    assert(mine.some((h) => h.path === "/dir/pinned.js"), "the engine never fetched the pinned script body");
    const bads = mine.filter((h) => String(h.referer ?? "").includes("127.0.0.1:6002") || String(h.referer ?? "").includes("/j/"));
    assert(bads.length === 0, "browser-direct hits on pinned fixture paths: " + JSON.stringify(bads.slice(0, 4)));
    /* CDP: the browser itself never touched a fixture origin. */
    const direct = rec.requests.filter((r3) => r3.url.startsWith(ORIGIN_A) || r3.url.startsWith(ORIGIN_B));
    assert(direct.length === 0, "browser-direct requests to fixture origins: " + JSON.stringify(direct.slice(0, 4).map((r3) => r3.url)));
    return "validated; fetch engine-served; popup engine-routed; anchor engine-routed; wire clean";
  });

  /* ---- #550 ship 2: Tier 2 DOM inspector, storage view, strict mode */

  /* ---- #544: WebSocket and WebRTC direct-vs-proxied fixtures -------
     Correction note: the first revision of these checks opened
     landing.html but kept openProxied's default #zl-marker wait,
     which only page.html carries, so they timed out by construction
     on a healthy engine - in every local and CI run alike. The
     "#641 wedge" was the same authoring bug in the repro probe;
     #641 is closed as a false alarm. The checks now wait for the
     marker landing.html actually contains. */

  await check("ws: plaintext ws:// echo rides the bridge and matches the direct reply (#525/#544)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/landing.html", "#zl-landing");
    const proxied = await evalIn(frame, "proxied plaintext ws echo", wsEchoProbeJs("ws://127.0.0.1:7101/api/ws-echo", "zl544-plain", 30000), 35000);
    assert(proxied.echo === "zl544-plain", "proxied plaintext ws echo failed: " + JSON.stringify(proxied));
    const dctx = await browser.newContext();
    const dp = await dctx.newPage();
    await dp.goto(ORIGIN_A + "/dir/landing.html");
    const direct = await evalIn(dp.mainFrame(), "direct plaintext ws echo", wsEchoProbeJs("ws://127.0.0.1:7101/api/ws-echo", "zl544-plain", 20000), 25000);
    await dctx.close();
    assert(direct.echo === "zl544-plain", "direct plaintext ws echo failed: " + JSON.stringify(direct));
    return "echo round trip identical, direct and proxied";
  });

  await check("ws: proxied wss to a self-signed origin settles honestly within the open deadline, never a silent stall (#544)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/landing.html", "#zl-landing");
    const r = await evalIn(frame, "proxied wss", wsEchoProbeJs(ORIGIN_T + "/api/ws-echo", "zl544-secure", 40000), 45000);
    assert(!r.timeout, "proxied wss never settled within 40s: silent stall, got " + JSON.stringify(r));
    if (r.echo) return "echo (the transport verified the self-signed cert)";
    assert(r.failed, "malformed proxied wss outcome: " + JSON.stringify(r));
    eq(r.failed.code, 1006, "proxied wss close code");
    assert(r.events.indexOf("error") !== -1, "proxied wss failed without an error event: " + JSON.stringify(r));
    return "honest failure: error event + abnormal close 1006 within the deadline";
  });

  await check("ws: the direct control echoes over native wss to the same TLS origin (#544)", async () => {
    const sctx = await browser.newContext({ ignoreHTTPSErrors: true });
    const sp = await sctx.newPage();
    await sp.goto(ORIGIN_T + "/");
    const r = await evalIn(sp.mainFrame(), "direct wss echo", wsEchoProbeJs(ORIGIN_T + "/api/ws-echo", "zl544-secure", 20000), 25000);
    await sctx.close();
    assert(r.echo === "zl544-secure", "direct wss echo failed: " + JSON.stringify(r));
    return "native wss echo ok";
  });

  await check("rtc: proxied pages expose no constructible RTCPeerConnection, the webkit- alias included; zl:ping reports unavailable (#544)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/landing.html", "#zl-landing");
    const rtc = await frame.evaluate(() => {
      const out = { unprefixed: typeof RTCPeerConnection, prefixed: typeof webkitRTCPeerConnection };
      try { new RTCPeerConnection({ iceServers: [] }); out.unprefixedConstructed = true; } catch (e) { out.unprefixedError = String(e); }
      try { new webkitRTCPeerConnection({ iceServers: [] }); out.prefixedConstructed = true; } catch (e) { out.prefixedError = String(e); }
      return out;
    });
    eq(rtc.unprefixed, "undefined", "RTCPeerConnection survived on a proxied page");
    eq(rtc.prefixed, "undefined", "webkitRTCPeerConnection survived on a proxied page (#544 alias hole)");
    assert(!rtc.unprefixedConstructed, "unprefixed RTC constructed on a proxied page");
    assert(!rtc.prefixedConstructed, "prefixed alias RTC constructed on a proxied page");
    const ping = await hostControl(page, { type: "zl:ping" });
    assert(ping && ping.ok === true && ping.capabilities && ping.capabilities.webrtc === "unavailable", "zl:ping capabilities wrong: " + JSON.stringify(ping).slice(0, 200));
    eq(ping.capabilities.websocketPlaintext, true, "websocketPlaintext capability");
    assert(ping.capabilities.websocket === "relay" || ping.capabilities.websocket === "native-bridge", "websocket capability");
    return "constructor + alias absent; capabilities report unavailable honestly";
  });

  await check("rtc: the direct control constructs, offers and gathers; relay-only without TURN yields no relay candidates (#544)", async () => {
    const ctx = await browser.newContext();
    const pg = await ctx.newPage();
    await pg.goto(ORIGIN_A + "/dir/landing.html");
    const r = await pg.evaluate(() => new Promise(async (resolve) => {
      const out = {};
      let pc = null;
      let relay = null;
      try {
        pc = new RTCPeerConnection({ iceServers: [] });
        pc.createDataChannel("zl");
        const offer = await pc.createOffer();
        out.offer = typeof offer.sdp === "string" && offer.sdp.length > 0;
        out.candidates = 0;
        pc.onicecandidate = (e) => { if (e.candidate) out.candidates++; };
        await pc.setLocalDescription(offer);
        relay = new RTCPeerConnection({ iceServers: [], iceTransportPolicy: "relay" });
        relay.createDataChannel("zl");
        const roffer = await relay.createOffer();
        out.relayOffer = typeof roffer.sdp === "string" && roffer.sdp.length > 0;
        out.relayCandidates = 0;
        relay.onicecandidate = (e) => { if (e.candidate) out.relayCandidates++; };
        await relay.setLocalDescription(roffer);
        setTimeout(() => { out.gathering = pc.iceGatheringState; out.relayGathering = relay.iceGatheringState; resolve(out); pc.close(); relay.close(); }, 3000);
      } catch (e) {
        out.error = String(e);
        resolve(out);
      }
    }));
    await ctx.close();
    assert(!r.error, "direct RTC probe errored: " + JSON.stringify(r));
    assert(r.offer === true, "direct createOffer produced no sdp: " + JSON.stringify(r));
    assert(r.relayOffer === true, "direct relay-only createOffer produced no sdp: " + JSON.stringify(r));
    assert(r.gathering === "gathering" || r.gathering === "complete", "direct gathering state: " + JSON.stringify(r));
    assert(r.relayCandidates === 0, "relay-only without TURN produced relay candidates: " + JSON.stringify(r));
    /* Host candidate counts are environment-dependent (0 in locked
       sandboxes): the acceptance is the differential - the direct arm
       runs the real gathering machinery, the proxied arm has no
       constructor at all. */
    return "offer + relay-only offer ok; host candidates " + r.candidates + " (informational)";
  });
  await check("dominspect: snapshot, styles, console and a CSSOM-only highlight through the real bridge (#550)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const cid = await probeClientId(page, frame);
    await frame.evaluate(() => {
      const d = document.createElement("div");
      d.id = "di-mark";
      d.textContent = "di-marker";
      document.body.appendChild(d);
      const inp = document.createElement("input");
      inp.value = "hunter2-secret";
      document.body.appendChild(inp);
    });
    const auth = await hostControl(page, { type: "zl:domInspect", op: "authorize", clientId: cid });
    assert(auth && auth.ok === true && typeof auth.gen === "number", "authorize failed: " + JSON.stringify(auth));
    await frame.evaluate(() => console.log("zl-di access_token=LEAKED"));
    const snap = await hostControl(page, { type: "zl:domInspect", op: "snapshot", clientId: cid });
    assert(snap.ok === true, "snapshot failed: " + JSON.stringify(snap).slice(0, 300));
    const flat = [];
    const walk = (n) => { flat.push(n); (n.children ?? []).forEach(walk); };
    walk(snap.tree);
    const mark = flat.find((n) => n.id === "di-mark");
    assert(mark, "marker node missing from the snapshot tree");
    assert(JSON.stringify(snap).indexOf("hunter2-secret") === -1, "input value leaked into the snapshot");
    const styles = await hostControl(page, { type: "zl:domInspect", op: "styles", clientId: cid, nodeId: mark.i });
    assert(styles.ok === true && Array.isArray(styles.styles) && styles.styles.length > 0, "styles failed: " + JSON.stringify(styles).slice(0, 300));
    const con = await hostControl(page, { type: "zl:domInspect", op: "console", clientId: cid });
    assert(con.ok === true && Array.isArray(con.entries), "console capture failed: " + JSON.stringify(con).slice(0, 300));
    const line = JSON.stringify(con.entries);
    assert(line.indexOf("token=[redacted]") !== -1, "console secret not redacted: " + line.slice(0, 300));
    assert(line.indexOf("LEAKED") === -1, "raw console secret leaked");
    const hl = await hostControl(page, { type: "zl:domInspect", op: "highlight", clientId: cid, nodeId: mark.i });
    assert(hl.ok === true, "highlight failed: " + JSON.stringify(hl));
    const overlay = await frame.evaluate(() => {
      const el = document.querySelector('[data-zl-di-hl="1"]');
      if (!el) return null;
      const o = el.getBoundingClientRect();
      const m = document.getElementById("di-mark").getBoundingClientRect();
      /* CSSOM writes reflect into the style attribute in a real
         browser, so the attribute is not the contract here; the
         unit suite proves the bridge never calls setAttribute. */
      return {
        fixed: getComputedStyle(el).position,
        covers: Math.abs(o.left - m.left) <= 1 && Math.abs(o.top - m.top) <= 1 && Math.abs(o.width - m.width) <= 1 && Math.abs(o.height - m.height) <= 1,
      };
    });
    assert(overlay, "no highlight overlay in the page");
    assert(overlay.fixed === "fixed", "overlay is not position fixed");
    assert(overlay.covers, "overlay does not cover the marker rect: " + JSON.stringify(overlay));
    const clear = await hostControl(page, { type: "zl:domInspect", op: "highlight", clientId: cid });
    assert(clear.ok === true, "highlight clear failed: " + JSON.stringify(clear));
    const gone = await frame.evaluate(() => document.querySelector('[data-zl-di-hl="1"]') === null);
    assert(gone, "overlay survived the clear");
    const rev = await hostControl(page, { type: "zl:domInspect", op: "revoke", clientId: cid });
    assert(rev.ok === true, "revoke failed: " + JSON.stringify(rev));
    return "validated; snapshot/styles/console/highlight; secrets redacted; overlay pinned to the rect";
  });

  await check("dominspect: the storage view needs the explicit grant and is capped and redacted (#550)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const cid = await probeClientId(page, frame);
    await frame.evaluate(() => {
      for (const area of [localStorage, sessionStorage]) {
        let n = area.length;
        while (n--) area.removeItem(area.key(0));
      }
      localStorage.setItem("zl-di-auth", "token=e2esecret");
      for (let i = 0; i < 200; i++) localStorage.setItem("zl-di-key-" + i, "v" + i);
      sessionStorage.setItem("zl-di-s1", "sessionval");
    });
    const authNo = await hostControl(page, { type: "zl:domInspect", op: "authorize", clientId: cid });
    assert(authNo.ok === true, "authorize failed: " + JSON.stringify(authNo));
    const refused = await hostControl(page, { type: "zl:domInspect", op: "storage", clientId: cid });
    assert(refused.ok === false && refused.error === "storage view not granted for this session", "ungranted storage view answered: " + JSON.stringify(refused));
    await hostControl(page, { type: "zl:domInspect", op: "revoke", clientId: cid });
    const authYes = await hostControl(page, { type: "zl:domInspect", op: "authorize", clientId: cid, storage: true });
    assert(authYes.ok === true, "storage-granted authorize failed: " + JSON.stringify(authYes));
    const view = await hostControl(page, { type: "zl:domInspect", op: "storage", clientId: cid });
    assert(view.ok === true, "storage view failed: " + JSON.stringify(view).slice(0, 300));
    eq(view.local.entries.length, 128, "local entries not capped at 128");
    eq(view.local.truncated, true, "truncated flag missing");
    const auth = view.local.entries.find((e) => e.k === "zl-di-auth");
    assert(auth, "auth entry missing from the capped view: first keys " +
      view.local.entries.slice(0, 5).map((e) => e.k).join(",") +
      " (n=" + view.local.entries.length + ")");
    eq(auth.v, "token=[redacted]", "secret value not redacted");
    assert(JSON.stringify(view).indexOf("e2esecret") === -1, "raw secret leaked in the storage view");
    const ses = view.session.entries.find((e) => e.k === "zl-di-s1");
    assert(ses, "session entry missing");
    eq(ses.v, "sessionval", "session value wrong");
    const rev = await hostControl(page, { type: "zl:domInspect", op: "revoke", clientId: cid });
    assert(rev.ok === true, "revoke failed: " + JSON.stringify(rev));
    await frame.evaluate(() => {
      for (const area of [localStorage, sessionStorage]) {
        let n = area.length;
        while (n--) area.removeItem(area.key(0));
      }
    });
    return "validated; grant gate honored; 128-entry cap; redacted; session view present";
  });

  await check("privacy: strict mode refuses diagnostics, keeps doctor, and a proxied page cannot flip it (#550)", async () => {
    const { page, frame } = await openProxied(ORIGIN_A + "/dir/page.html");
    const cid = await probeClientId(page, frame);
    const flip = await evalIn(frame, "zl:privacy from a proxied page", '() => new Promise((res) => { const ch = new MessageChannel(); const ctl = (globalThis.__zlSwCtl||navigator.serviceWorker.controller); if (!ctl) return res({ ok: false, error: "no controller" }); ctl.postMessage({ type: "zl:privacy", strict: true }, [ch.port2]); ch.port1.onmessage = (e) => res(e.data); setTimeout(() => res({ ok: false, error: "timeout" }), 5000); })');
    eq(flip.error, "host-only control message", "a proxied page flipped the strict privacy mode: " + JSON.stringify(flip));
    const on = await hostControl(page, { type: "zl:privacy", strict: true });
    assert(on.ok === true && on.strict === true, "strict toggle failed: " + JSON.stringify(on));
    const refusedNetlog = await hostControl(page, { type: "zl:getNetLog", since: 0 });
    eq(refusedNetlog.error, "strict privacy mode: diagnostic surface refused", "netlog answered under strict privacy");
    const refusedInspect = await hostControl(page, { type: "zl:domInspect", op: "authorize", clientId: cid });
    eq(refusedInspect.error, "strict privacy mode: diagnostic surface refused", "domInspect answered under strict privacy");
    const doc = await hostControl(page, { type: "zl:doctor" });
    assert(doc && Array.isArray(doc.checks), "doctor refused under strict privacy (passive evidence must stay available): " + JSON.stringify(doc).slice(0, 200));
    const off = await hostControl(page, { type: "zl:privacy", strict: false });
    assert(off.ok === true && off.strict === false, "leaving strict mode failed: " + JSON.stringify(off));
    const netlog = await hostControl(page, { type: "zl:getNetLog", since: 0 });
    assert(Array.isArray(netlog.entries), "netlog did not recover after leaving strict mode: " + JSON.stringify(netlog).slice(0, 200));
    return "validated; host-only; netlog/domInspect refused; doctor preserved; recovery clean";
  });

  /* ---- report ------------------------------------------------------ */

  const failed = results.filter((r) => !r.ok);
  console.log("");
  console.log("== browser E2E summary: " + (results.length - failed.length) + " passed, " + failed.length + " failed ==");
  if (failed.length) {
    console.log("engine server output tail:");
    console.log(engineErr.join("").split("\n").slice(-30).join("\n"));
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.log("[HARNESS-ERROR] " + (e?.stack ?? e));
    process.exitCode = 1;
  })
  .finally(async () => {
    try { if (browser) await browser.close(); } catch {}
    try { fixtureA?.stop(); } catch {}
    try { fixtureB?.stop(); } catch {}
    try { fixtureT?.stop(); } catch {}
    try { engineProc?.kill("SIGKILL"); } catch {}
  });
