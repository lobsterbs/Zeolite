
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const ENGINE = "http://127.0.0.1:6002";
const STATIC = process.env.ZL_STATIC ?? resolve("app/dist");
const PORT = 7103;
const ORIGIN = "http://127.0.0.1:" + PORT;
const DROPC_PORT = 7104;
const PAGE_HTML = readFileSync(join(dirname(new URL(import.meta.url).pathname), "delivery-fault-page.html"), "utf8");

const counts = { GET: 0, POST: 0, POSTOK: 0, PAGE: 0, OTHER: 0, DROPH: 0, DROPC: 0 };
const seen = [];
const server = createServer((req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  if (req.url === "/fault-page") {
    counts.PAGE++;
    res.setHeader("content-type", "text/html");
    res.end(PAGE_HTML);
    return;
  }
  if (req.url.startsWith("/ok")) {
    let n = 0;
    req.on("data", (c) => { n += c.length; });
    req.on("end", () => {
      counts.POSTOK++;
      seen.push("ok:" + req.method + ":" + n + ":" + res.socket.remotePort + ":q=" + (req.url.split("?")[1] ?? "-"));
      res.setHeader("content-type", "text/plain");
      res.end("ok");
    });
    return;
  }
  if (req.url === "/log") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ counts, seen }));
    return;
  }
  if (req.url.startsWith("/drop-headers")) {
    
    counts.DROPH++;
    seen.push("droph:" + req.method + ":" + res.socket.remotePort + ":q=" + (req.url.split("?")[1] ?? "-"));
    res.socket.destroy();
    return;
  }
  if (req.url.split("?")[0] === "/commit") {
    
    let n = 0;
    req.on("data", (c) => { n += c.length; });
    req.on("end", () => {
      const m = req.method === "POST" ? "POST" : "GET";
      counts[m]++;
      seen.push("commit:" + m + ":" + n + ":" + res.socket.remotePort + ":q=" + (req.url.split("?")[1] ?? "-"));
      res.socket.destroy();
    });
    return;
  }
  counts.OTHER++;
  seen.push("other:" + req.method + ":" + req.url);
  res.statusCode = 404;
  res.end("no");
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));


const dropConnServer = createServer(() => {});
dropConnServer.on("connection", (s) => {
  counts.DROPC++;
  seen.push("dropc");
  s.destroy();
});
await new Promise((r) => dropConnServer.listen(DROPC_PORT, "127.0.0.1", r));

let engineProc = null;
const engineErr = [];
async function waitFor(msg, ms, fn) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(200);
  }
  throw new Error("timeout: " + msg + " ; engine log tail: " + engineErr.join("").slice(-400));
}

async function startEngine() {
  const bin = resolve("target/release/zeolite-server");
  if (!existsSync(bin)) throw new Error("zeolite-server not built: " + bin);
  engineProc = spawn(bin, ["--port", "6002", "--static", STATIC], {
    env: { ...process.env, ZL_TEST_ALLOW_PRIVATE_DESTS: "1", ZL_TEST_EGRESS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engineProc.stdout.on("data", (c) => engineErr.push(String(c)));
  engineProc.stderr.on("data", (c) => engineErr.push(String(c)));
  await waitFor("engine on " + ENGINE, 60000, async () => {
    try { const r = await fetch(ENGINE + "/sw.js"); return r.status === 200; } catch { return false; }
  });
}


function send(pg, msg, timeoutMs = 20000) {
  return pg.evaluate(([m, t]) => new Promise((res) => {
    const ch = new MessageChannel();
    const c = (globalThis.__zlSwCtl||navigator.serviceWorker.controller);
    if (!c) return res({ ok: false, error: "no controller" });
    ch.port1.onmessage = (e) => res(e.data);
    c.postMessage(m, [ch.port2]);
    setTimeout(() => res({ ok: false, error: "timeout" }), t);
  }), [msg, timeoutMs]);
}

async function controlledHost(ctx) {
  const pg = await ctx.newPage();
  await pg.goto(ENGINE + "/", { waitUntil: "domcontentloaded", timeout: 45000 });
  await pg.evaluate(() =>
    navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" }).catch(() => null),
  );
  for (let i = 0; i < 80; i++) {
    if (await pg.evaluate(() => !!(globalThis.__zlSwCtl||navigator.serviceWorker.controller)).catch(() => false)) return pg;
    await sleep(500);
  }
  throw new Error("the service worker never controlled the host page");
}

const honestFailure = (r) =>
  !r || r.ok === true || !r.err && !(r.ok === false && r.status >= 500);

let browser = null;
try {
  await startEngine();
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const ctx = await browser.newContext();
  const host = await controlledHost(ctx);
  const h = await send(host, { type: "zl:navHandle", dest: ORIGIN + "/fault-page" });
  if (!h || h.ok !== true) throw new Error("navHandle mint refused: " + JSON.stringify(h));
  await host.close();
  const page = await ctx.newPage();
  await page.goto(ENGINE + h.url, { waitUntil: "commit", timeout: 60000 });
  await page.waitForFunction(() => window.__zl_fault !== null && window.__zl_fault !== undefined, null, { timeout: 45000 });
  const results = await page.evaluate(() => window.__zl_fault);
  await sleep(1500);
  const log = await (await fetch(ORIGIN + "/log")).json();
  const post = results.find((r) => r.kind === "post");
  const get = results.find((r) => r.kind === "get");
  const control = results.find((r) => r.kind === "control");
  const posth = results.find((r) => r.kind === "posth");
  const postc = results.find((r) => r.kind === "postc");
  console.log("RESULTS " + JSON.stringify(results));
  console.log("WIRE " + JSON.stringify(log));
  const failures = [];
  if (log.counts.POST !== 1)
    failures.push("POST attempts " + log.counts.POST + " (expected exactly 1). If the count is 2, this is the vendored libcurl.js v0.7.4 pooled-connection re-send: a non-idempotent request on a reused connection that dies before any response byte is silently re-dispatched by libcurl itself (see the header comment). Fix needs the vendored wasm seam, not the engine gates - they already refuse this replay. This is red today (deterministic on the full three-phase fixture, 5/5 runs) until the vendored libcurl-wasm seam ships a per-request no-retry option.");
  if (log.counts.GET < 1 || log.counts.GET > 8) failures.push("GET attempts " + log.counts.GET + " outside [1,8] (idempotent replays are legal; 8 is the concurrent-kill run worst case, see header; above 8 is a runaway re-send)");
  if (honestFailure(post)) failures.push("POST drop answered as success: " + JSON.stringify(post));
  if (honestFailure(get)) failures.push("GET drop answered as success: " + JSON.stringify(get));
  if (!control.ok || control.status !== 200) failures.push("healthy POST control failed: " + JSON.stringify(control));
  if (log.counts.POSTOK !== 1) failures.push("healthy POST control seen " + log.counts.POSTOK + " times");
  if (log.counts.PAGE < 1) failures.push("fault page never loaded through the engine");
  if (log.counts.DROPH !== 1) failures.push("after-headers drop: POST attempts " + log.counts.DROPH + " (expected exactly 1; the SW reset+retry is gated by retryable()/IDEMPOTENT_METHODS in transport.ts, a POST must never be re-dispatched)");
  if (honestFailure(posth)) failures.push("after-headers drop answered as success: " + JSON.stringify(posth));
  if (log.counts.DROPC !== 1) failures.push("before-connect drop: TCP accepts " + log.counts.DROPC + " (expected exactly 1; a connect-phase failure is delivery-unknown for a non-idempotent request, no automatic retry is legal)");
  if (honestFailure(postc)) failures.push("before-connect drop answered as success: " + JSON.stringify(postc));
  if (failures.length) {
    console.log("FAIL delivery fault injection");
    for (const f of failures) console.log("  - " + f);
    process.exitCode = 1;
  } else {
    console.log("PASS all three #454 fault phases: drop-after-acceptance POST seen once (never replayed), GET attempts " + log.counts.GET + " in [1,8], after-headers POST once, before-connect POST one accept, all drops answered honestly, healthy control 200");
  }
} finally {
  await browser?.close();
  engineProc?.kill();
  await new Promise((r) => server.close(r));
  await new Promise((r) => dropConnServer.close(r));
}
