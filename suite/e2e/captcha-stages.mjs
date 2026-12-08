

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const ENGINE_PORT = 6029;
const FX_PORT = 7135;
const ENGINE = "http://127.0.0.1:" + ENGINE_PORT;
const ORIGIN = "http://127.0.0.1:" + FX_PORT;

const KEYS = {
  recaptcha: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MxJIkGw6",
  hcaptcha: "10000000-ffff-ffff-ffff-000000000001",
  turnstile: "1x00000000000000000000AA",
};
const BOOTSTRAP = {
  recaptcha: "https://www.google.com/recaptcha/api.js",
  hcaptcha: "https://js.hcaptcha.com/1/api.js",
  turnstile: "https://challenges.cloudflare.com/turnstile/v0/api.js",
};

const results = [];
let engineProc = null;
let engineErr = [];
let fixtureServer = null;
let browser = null;
let context = null;
let host = null;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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
function skip(name, reason) {
  results.push({ name, ok: true, skipped: true });
  console.log("[SKIP] " + name + " | " + reason);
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
    await sleep(250);
  }
  throw new Error("timeout waiting for " + label + (last ? "; last error: " + last : ""));
}
async function startEngine() {
  const bin = resolve("target/release/zeolite-server");
  if (!existsSync(bin)) {
    throw new Error("zeolite-server not built: " + bin + " (cargo build -p zeolite-server --release)");
  }
  engineProc = spawn(bin, ["--port", String(ENGINE_PORT), "--static", resolve("app/dist")], {
    env: {
      ...process.env,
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
}


function pageHtml(provider) {
  const key = KEYS[provider];
  const script =
    provider === "recaptcha"
      ? '<script src="https://www.google.com/recaptcha/api.js" async defer></script>'
      : provider === "hcaptcha"
        ? '<script src="https://js.hcaptcha.com/1/api.js" async defer></script>'
        : '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>';
  const cls = provider === "recaptcha" ? "g-recaptcha" : provider === "hcaptcha" ? "h-captcha" : "cf-turnstile";
  const cb = provider === "turnstile" ? ' data-callback="zlTs"' : "";
  const pre = provider === "turnstile" ? '<script>window.zlTsToken="";window.zlTs=function(t){window.zlTsToken=t;};</script>' : "";
  const getter =
    provider === "recaptcha"
      ? "window.zlToken = () => (typeof grecaptcha !== 'undefined' && grecaptcha.getResponse) ? grecaptcha.getResponse() : '';"
      : provider === "hcaptcha"
        ? "window.zlToken = () => (typeof hcaptcha !== 'undefined' && hcaptcha.getResponse) ? hcaptcha.getResponse() : '';"
        : "window.zlToken = () => window.zlTsToken;";
  return (
    "<!doctype html><html><head><title>zl-captcha-fx</title>" +
    script +
    "</head><body>" +
    '<p id="zl-marker">captcha-fx</p>' +
    '<div id="zl-widget" class="' + cls + '" data-sitekey="' + key + '"' + cb + "></div>" +
    pre +
    "<script>" + getter + "</script>" +
    "</body></html>"
  );
}

function startFixtureServer() {
  const pages = new Map(Object.keys(KEYS).map((p) => ["/" + p + ".html", pageHtml(p)]));
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (pages.has(path)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(pages.get(path));
    } else if (path === "/ping") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pong");
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no such fixture page");
    }
  });
  server.listen(FX_PORT, "127.0.0.1");
  return server;
}

async function egressOk(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
    return r.ok;
  } catch {
    return false;
  }
}


function allFrames(root) {
  if (typeof root.frames === "function") return root.frames();
  const out = [root];
  for (const c of root.childFrames()) out.push(...allFrames(c));
  return out;
}
async function frameWithSel(root, sel, timeoutMs) {
  return await waitFor("frame containing " + sel, timeoutMs, async () => {
    for (const f of allFrames(root)) {
      try {
        if ((await f.locator(sel).count()) > 0) return f;
      } catch {}
    }
    return null;
  });
}
async function widgetRendered(root, sel, timeoutMs) {
  try {
    await root.locator(sel).first().waitFor({ state: "attached", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}


async function driveWidget(root, provider) {
  try {
    if (provider === "recaptcha") {
      const anchor = await frameWithSel(root, ".rc-anchor-checkbox-holder", 30000);
      await anchor.locator(".rc-anchor-checkbox-holder").first().click({ timeout: 20000 });
    } else if (provider === "hcaptcha") {
      const anchor = await frameWithSel(root, ".check", 30000);
      await anchor.locator(".check").first().click({ timeout: 20000 });
      const challenge = await frameWithSel(root, ".button-submit", 30000);
      await challenge.locator(".button-submit").first().click({ timeout: 20000 });
    }
    
    return { drove: true, error: "" };
  } catch (e) {
    return { drove: false, error: String(e?.message ?? e) };
  }
}
async function pollToken(root, provider, timeoutMs) {
  try {
    return await waitFor(provider + " token", timeoutMs, async () => {
      try {
        const t = await root.evaluate("() => (window.zlToken ? window.zlToken() : '')");
        return t ? t : null;
      } catch {
        return null;
      }
    });
  } catch {
    return "";
  }
}

async function openProxied(target) {
  const pg = await context.newPage();
  await pg.goto(ENGINE + "/?url=" + encodeURIComponent(target));
  const frame = await waitFor("proxied frame for " + target, 60000, async () => {
    for (const f of pg.frames()) {
      try {
        if (f.url().startsWith(ENGINE + "/j/") && (await f.locator("#zl-marker").count()) > 0) return f;
      } catch {}
    }
    return null;
  });
  return { page: pg, frame };
}


async function pullTrace() {
  return await host.evaluate(
    () =>
      new Promise((res, rej) => {
        const ctl = (globalThis.__zlSwCtl||navigator.serviceWorker.controller);
        if (!ctl) return rej(new Error("no controller"));
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => {
          ch.port1.close();
          res(e.data);
        };
        ctl.postMessage({ type: "zl:captchaTrace" }, [ch.port2]);
        setTimeout(() => rej(new Error("captchaTrace ack timeout")), 8000);
      }),
  );
}

async function providerPair(provider) {
  /* ---- the direct oracle ---- */
  const directPg = await context.newPage();
  await directPg.goto(ORIGIN + "/" + provider + ".html");
  const directRendered = await widgetRendered(directPg, "#zl-widget iframe", 60000);
  let directToken = "";
  let directNote = "";
  if (!directRendered) {
    directNote = "the direct oracle could not render the widget";
  } else {
    const drive = await driveWidget(directPg, provider);
    directToken = await pollToken(directPg, provider, 40000);
    directNote = (drive.drove ? "drive ok" : "drive failed: " + drive.error) + (directToken ? ", token" : ", no token");
  }
  await directPg.close();

  if (!directRendered) {
    
    skip(provider + " stage pair", directNote + " (egress or provider variance); the proxied comparison is unverified, honestly");
    return;
  }

  /* ---- the proxied parity arm ---- */
  await check(provider + ": proxied parity with a secret-free observable stage trace", async () => {
    const prox = await openProxied(ORIGIN + "/" + provider + ".html");
    const proxRendered = await widgetRendered(prox.frame, "#zl-widget iframe", 90000);
    assert(proxRendered, "the widget did not render through the engine");
    const drive = await driveWidget(prox.frame, provider);
    const proxToken = await pollToken(prox.frame, provider, 45000);
    const snap = await pullTrace();
    assert(snap?.ok === true, "zl:captchaTrace refused: " + JSON.stringify(snap).slice(0, 200));

    const attempts = (snap.attempts ?? []).filter((a) => a.provider === provider);
    assert(attempts.length > 0, "no trace attempts recorded for provider " + provider);
    const stages = attempts.flatMap((a) => a.stages.map((s) => s.stage));
    assert(stages.includes("ASSET_LOAD"), "no ASSET_LOAD stage observed for " + provider);
    assert(stages.includes("FRAME_HANDSHAKE"), "no FRAME_HANDSHAKE stage observed for " + provider);

    const vocab = new Set(["200", "403", "429", "other-status", "transport-failure"]);
    for (const a of attempts) {
      for (const s of a.stages) {
        if (s.outcome !== undefined) assert(vocab.has(s.outcome), "non-vocabulary outcome in the trace: " + JSON.stringify(s));
        if (s.stage === "SUBMISSION") assert(s.url === undefined, "a SUBMISSION record leaked a URL: " + JSON.stringify(s));
      }
    }
    const raw = JSON.stringify(snap);
    for (const key of Object.values(KEYS)) assert(!raw.includes(key), "the trace leaked a site key: " + key);

    if (directToken && !proxToken) {
      throw new Error("divergence: the direct oracle solved (" + directNote + ") but the proxied arm did not");
    }
    const verifySeen = stages.includes("SUBMISSION") || stages.includes("VERIFY_OUTCOME");
    return (
      (proxToken ? "token parity; " : "no token on this arm (reported honestly); ") +
      "stages: " + [...new Set(stages)].join(", ") +
      (verifySeen ? "; verify-family observed" : "; verify-family not observed (reported, not guessed)") +
      "; direct: " + directNote +
      (drive.drove ? "" : "; proxied drive failed: " + drive.error)
    );
  });
}

async function main() {
  console.log("== Zeolite captcha stage trace suite (issue #451) ==");
  const egress = {};
  for (const p of Object.keys(BOOTSTRAP)) egress[p] = await egressOk(BOOTSTRAP[p]);
  fixtureServer = startFixtureServer();
  await startEngine();
  browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
  context = await browser.newContext();

  host = await context.newPage();
  
  await host.goto(ENGINE + "/?url=" + encodeURIComponent(ORIGIN + "/ping"));
  try {
    await waitFor("engine SW controller", 15000, () => host.evaluate(() => (globalThis.__zlSwCtl||navigator.serviceWorker.controller) !== null).catch(() => false));
  } catch {
    await host.reload();
    await waitFor("engine SW controller after reload", 30000, () => host.evaluate(() => (globalThis.__zlSwCtl||navigator.serviceWorker.controller) !== null).catch(() => false));
  }

  for (const p of Object.keys(KEYS)) {
    if (!egress[p]) {
      skip(p + " stage pair", "no egress to " + BOOTSTRAP[p] + "; skipped with reason, not failed");
      continue;
    }
    await providerPair(p);
  }

  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  console.log("");
  console.log("== captcha-stages summary: " + (results.length - failed.length - skipped.length) + " passed, " + failed.length + " failed, " + skipped.length + " skipped ==");
  console.log(
    "== E2E-JSON == " +
      JSON.stringify({
        suite: "captcha-stages",
        passed: results.length - failed.length - skipped.length,
        failed: failed.length,
        skipped: skipped.map((r) => r.name),
        failures: failed.map((r) => r.name),
      }),
  );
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
    
    const hardExit = setTimeout(() => process.exit(process.exitCode ?? 0), 15000);
    try {
      if (browser) await browser.close();
    } catch {}
    try {
      if (fixtureServer) fixtureServer.close();
    } catch {}
    try {
      if (engineProc) engineProc.kill();
    } catch {}
    clearTimeout(hardExit);
  });
