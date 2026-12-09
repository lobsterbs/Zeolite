import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

// Browserbench.org suites driven through the local engine in headless
// Chromium inside the real isolated pane: the /?url= boot page frames the
// pane under the engine shell exactly like normal browsing, and the suite
// runs in that frame. Shell and pane are same-origin, so harness
// top.currentResolve/currentReject writes round-trip on the shell window.
// --top-level opens the minted route as the top document instead (debug
// fallback). An init script bridges top.currentResolve/currentReject from
// the pane window onto the shell window so framed harnesses resolve them.
// Records per-suite scores, per-test results and page errors to
// JSON: scores measure performance, page errors and failed tests gate on bugs.
// Usage: node suite/e2e/browserbench.mjs [--mode full|smoke] [--suites jetstream,speedometer,motionmark] [--top-level] [--out suite/browserbench.json]
// Set BB_CHANNEL (e.g. "chrome") to launch that browser channel instead of the
// bundled Chromium; CI installs the latest stable Google Chrome.

const ENGINE_PORT = Number(process.env.ZL_E2E_PORT ?? 6002);
const ENGINE = "http://127.0.0.1:" + ENGINE_PORT;
const HOST = "browserbench.org";

const args = process.argv.slice(2);
const opt = { mode: "full", suites: null, out: "suite/browserbench.json", topLevel: false };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--mode") opt.mode = args[++i];
  else if (args[i] === "--suites") opt.suites = args[++i].split(",");
  else if (args[i] === "--out") opt.out = args[++i];
  else if (args[i] === "--top-level") opt.topLevel = true;
}

function jetstreamState() {
  const t = document.body.innerText;
  const running = /Running\.\.\./.test(t);
  const cells = Array.from(document.querySelectorAll('[id^="results-cell-"]')).filter((el) => !el.id.endsWith("-time"));
  const nums = cells.map((el) => Number((el.textContent || "").trim())).filter((v) => Number.isFinite(v) && v > 0);
  const m = t.match(/Score[\s]*([\d.]+)/);
  const overall = m && Number.isFinite(Number(m[1])) && Number(m[1]) > 0
    ? Number(m[1])
    : (nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null);
  return { running: running, n: cells.length, score: overall };
}
function jetstreamExtract() {
  const t = document.body.innerText;
  const cells = Array.from(document.querySelectorAll('[id^="results-cell-"]')).filter((el) => !el.id.endsWith("-time"));
  const tests = cells.map((el) => ({ name: el.id.slice("results-cell-".length), value: (el.textContent || "").trim() }));
  const nums = tests.map((x) => Number(x.value)).filter((v) => Number.isFinite(v) && v > 0);
  const m = t.match(/Score[\s]*([\d.]+)/);
  const overall = m && Number.isFinite(Number(m[1])) && Number(m[1]) > 0 ? Number(m[1]) : (nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null);
  const errs = Array.from(document.querySelectorAll(".result.error, [class*=error]"))
    .map((e) => (e.textContent || "").trim().slice(0, 120)).filter(Boolean).slice(0, 20);
  return { score: overall, tests: tests, testErrors: errs };
}
function speedometerState() {
  const t = document.body.innerText;
  const m = t.match(/([\d.]+)\s*[Rr]uns per minute/) || t.match(/Score[\s:]*([\d.]+)/);
  const running = /Running/i.test(t) && !m;
  return { running: running, n: document.querySelectorAll("table tr").length, score: m ? Number(m[1]) : null };
}
function speedometerExtract() {
  const t = document.body.innerText;
  const m = t.match(/([\d.]+)\s*[Rr]uns per minute/) || t.match(/Score[\s:]*([\d.]+)/);
  const tests = Array.from(document.querySelectorAll("table tr"))
    .map((tr) => (tr.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160))
    .filter((s) => s.length > 3).slice(0, 40);
  return { score: m ? Number(m[1]) : null, tests: tests };
}
function motionmarkState() {
  const t = document.body.innerText;
  const m = t.match(/Score[\s:]*([\d.]+)/) || t.match(/([\d.]+)\s*fps/i);
  const running = /Running|running|benchmark/i.test(t) && !m;
  return { running: running, n: document.querySelectorAll("table tr").length, score: m ? Number(m[1]) : null };
}
function motionmarkExtract() {
  const t = document.body.innerText;
  const m = t.match(/Score[\s:]*([\d.]+)/) || t.match(/([\d.]+)\s*fps/i);
  const tests = Array.from(document.querySelectorAll("table tr"))
    .map((tr) => (tr.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160))
    .filter((s) => s.length > 3).slice(0, 60);
  return { score: m ? Number(m[1]) : null, tests: tests };
}

const SUITES = {
  jetstream: {
    name: "jetstream",
    url: opt.mode === "smoke"
      ? "https://" + HOST + "/JetStream3.0/?test=sqlite3-wasm&startAutomatically=true&iterationCount=1"
      : "https://" + HOST + "/JetStream3.0/?startAutomatically=true",
    start: null,
    // Full suite through the engine needs far more than the bundled-browser
    // 25-minute cap on a shared runner (the pre-fix runs were still mid-suite
    // at 25 min); 55 min fits the observed pace with the stability check ending
    // it early once the score settles.
    timeoutMs: 55 * 60 * 1000,
    state: jetstreamState,
    extract: jetstreamExtract,
  },
  speedometer: {
    name: "speedometer",
    url: "https://" + HOST + "/Speedometer3.1/",
    async start(pg) {
      await pg.locator("button", { hasText: "Start Test" }).first().click();
    },
    timeoutMs: 15 * 60 * 1000,
    state: speedometerState,
    extract: speedometerExtract,
  },
  motionmark: {
    name: "motionmark",
    url: "https://" + HOST + "/MotionMark1.3.2/",
    async start(pg) {
      await pg.click("#start-button");
    },
    timeoutMs: 25 * 60 * 1000,
    state: motionmarkState,
    extract: motionmarkExtract,
  },
};

let engineProc = null;
const engineErr = [];
async function startEngine() {
  const bin = resolve("target/release/zeolite-server");
  if (!existsSync(bin))
    throw new Error("zeolite-server not built: " + bin + " (cargo build -p zeolite-server --release)");
  engineProc = spawn(bin, ["--port", String(ENGINE_PORT), "--static", resolve("app/dist")], {
    env: { ...process.env, ZL_TEST_ALLOW_PRIVATE_DESTS: "1", ZL_TEST_EGRESS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engineProc.stdout.on("data", (c) => engineErr.push(String(c)));
  engineProc.stderr.on("data", (c) => engineErr.push(String(c)));
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      const r = await fetch(ENGINE + "/");
      if (r.status === 200) return;
    } catch {}
    if (Date.now() > deadline)
      throw new Error("engine never came up on " + ENGINE + "\n" + engineErr.join("").split("\n").slice(-20).join("\n"));
    await sleep(250);
  }
}

// Wait until the /?url= boot page has framed the pane, then return that
// frame (keyed /j/ routes and hostless path routes both serve the pane).
async function waitPaneFrame(pg, targetUrl, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    for (const f of pg.frames()) {
      if (f === pg.mainFrame()) continue;
      const u = f.url();
      if (u.startsWith(ENGINE + "/") && !u.includes("?url=")) return f;
    }
    if (Date.now() > deadline) throw new Error("boot page never minted a pane frame for " + targetUrl);
    await sleep(300);
  }
}

// --top-level fallback: mint the pane route via a throwaway boot page, then
// open the route itself as the top document.
async function mintJUrl(context, targetUrl) {
  const boot = await context.newPage();
  try {
    await boot.goto(ENGINE + "/?url=" + encodeURIComponent(targetUrl), { timeout: 60000 });
    const frame = await waitPaneFrame(boot, targetUrl, 90000);
    return frame.url();
  } finally {
    await boot.close().catch(() => {});
  }
}

async function runSuite(context, cfg) {
  const rec = {
    name: cfg.name, url: cfg.url, ok: false, score: null, tests: null,
    errors: [], warnings: [], badResponses: [], durationMs: 0,
  };
  const t0 = Date.now();
  let pg = null;
  try {
    pg = await context.newPage();
    pg.on("pageerror", (err) => rec.errors.push({ msg: String(err).slice(0, 300) }));
    pg.on("console", (m) => {
      const t = m.text();
      if (m.type() === "error" && t.length < 300 && !/\b404\b/.test(t)) rec.warnings.push(t.slice(0, 200));
    });
    pg.on("response", (res) => {
      if (res.status() >= 400) rec.badResponses.push(res.status() + " " + res.url().slice(0, 140));
    });
    let view;
    if (opt.topLevel) {
      const jurl = await mintJUrl(context, cfg.url);
      rec.jurl = jurl.slice(0, 80);
      await pg.goto(jurl, { timeout: 90000 });
      view = pg.mainFrame();
    } else {
      // Real isolated setup: the /?url= boot page stays top-level and the
      // suite runs inside the pane frame it creates.
      await pg.goto(ENGINE + "/?url=" + encodeURIComponent(cfg.url), { timeout: 90000 });
      const pane = await waitPaneFrame(pg, cfg.url, 90000);
      // the boot page's load event does not cover the pane frame; wait for
      // the pane's own load so deferred module scripts (Speedometer's main.mjs
      // wires onclick only then) are executed before we click Start
      await pane.waitForLoadState("load", { timeout: 60000 }).catch(() => {});
      rec.jurl = pane.url().slice(0, 80);
      rec.framed = true;
      view = pane;
    }
    if (cfg.start) await cfg.start(view);
    let last = null;
    let stable = 0;
    const deadline = Date.now() + cfg.timeoutMs;
    while (Date.now() < deadline) {
      await sleep(5000);
      let snap = null;
      try { snap = await view.evaluate(cfg.state); } catch { /* mid-nav */ }
      if (snap && !snap.running && snap.n > 0) {
        if (last && snap.n === last.n && snap.score === last.score) {
          stable++;
          if (stable >= 3) { rec.score = snap.score; break; }
        } else stable = 0;
        last = snap;
      } else if (snap) {
        last = snap;
        stable = 0;
      }
    }
    if (rec.score === null && last && !last.running) rec.score = last.score;
    if (rec.score === null && !(last && last.n > 0 && !last.running))
      throw new Error("suite never finished within " + Math.round(cfg.timeoutMs / 1000) + "s (last: " + JSON.stringify(last) + ")");
    const extracted = await view.evaluate(cfg.extract).catch(() => null);
    if (extracted) {
      if (extracted.score != null) rec.score = extracted.score;
      rec.tests = extracted.tests ?? null;
      if (extracted.testErrors) rec.errors.push(...extracted.testErrors.map((e) => ({ testError: e })));
    }
    rec.ok = rec.errors.length === 0;
  } catch (err) {
    rec.ok = false;
    rec.errors.push({ msg: String(err?.message ?? err).slice(0, 300) });
  } finally {
    rec.durationMs = Date.now() - t0;
    rec.badResponses = rec.badResponses.slice(0, 10);
    if (pg) await pg.close().catch(() => {});
  }
  return rec;
}

async function main() {
  await startEngine();
  const browser = await chromium.launch({
    args: ["--disable-dev-shm-usage"],
    ...(process.env.BB_CHANNEL ? { channel: process.env.BB_CHANNEL } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (!opt.topLevel) {
    // Framed mode: JetStream's document.write'd magic frame calls
    // top.currentResolve / top.currentReject, and native top is the boot
    // page. Bridge those two globals from the pane window onto the top
    // window (shell and pane are same-origin on the local engine).
    await context.addInitScript(() => {
      if (window !== window.top) return;
      const paneWin = () => {
        const f = document.getElementById("zl-frame");
        return f && f.contentWindow ? f.contentWindow : null;
      };
      for (const k of ["currentResolve", "currentReject"]) {
        Object.defineProperty(window, k, {
          configurable: true,
          get: () => { const w = paneWin(); return w ? w[k] : undefined; },
          set: (v) => { const w = paneWin(); if (w) w[k] = v; },
        });
      }
    });
  }
  // Default full set is jetstream + speedometer: both expose a text results
  // DOM. motionmark renders to canvas and is opt-in via --suites motionmark.
  const names = opt.mode === "smoke" ? ["jetstream"] : (opt.suites ?? ["jetstream", "speedometer"]);
  const out = { run: { at: new Date().toISOString(), engine: ENGINE, mode: opt.mode, framed: !opt.topLevel }, suites: [] };
  let failed = 0;
  for (const name of names) {
    const cfg = SUITES[name];
    if (!cfg) { console.log("[SKIP] unknown suite " + name); continue; }
    console.log("[RUN] " + cfg.name + " " + cfg.url);
    const rec = await runSuite(context, cfg);
    out.suites.push(rec);
    console.log("[" + (rec.ok ? "PASS" : "FAIL") + "] " + rec.name +
      " | score=" + rec.score + " tests=" + (rec.tests ? rec.tests.length : 0) +
      " errors=" + rec.errors.length + " warnings=" + rec.warnings.length +
      " badResponses=" + rec.badResponses.length + " " + Math.round(rec.durationMs / 1000) + "s");
    if (rec.errors.length) console.log("  errors: " + JSON.stringify(rec.errors.slice(0, 5)));
    if (!rec.ok) failed++;
  }
  if (failed) out.engineTail = engineErr.join("").split("\n").slice(-20);
  writeFileSync(opt.out, JSON.stringify(out, null, 1));
  console.log("wrote " + opt.out);
  await browser.close();
  if (engineProc) engineProc.kill();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("browserbench harness failed: " + String(err?.stack ?? err));
  if (engineProc) engineProc.kill();
  process.exit(2);
});
