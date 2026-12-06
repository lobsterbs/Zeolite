/* Outlook live probe (sprite-only, never pushed to main): drive the
   LIVE pin-239 content origin with playwright chromium, follow the
   outlook.live.com/mail boot, and record what happens at the MSAL
   authorize navigation: final URLs, response statuses (411/401/5xx),
   console/page errors, and whether the authorize pane renders a form. */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chromium } from "/home/sprite/z-scope/suite/e2e/node_modules/playwright/index.mjs";

const LIVE = "https://lobsterbrowse-content-t189.onrender.com";
const TARGET = process.env.ZL_TARGET || "https://outlook.live.com/mail/";
const OUT = process.env.ZL_OUT || "/home/sprite/probe-outlook-out.json";

async function main() {
  const browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const pg = await ctx.newPage();
  const navs = [];
  const badResp = [];
  const cons = [];
  const errs = [];
  pg.on("framenavigated", (f) => {
    try { navs.push({ frame: f === pg.mainFrame() ? "top" : "pane", url: f.url().slice(0, 400) }); } catch {}
  });
  pg.on("response", (r) => {
    const s = r.status();
    if (s >= 400) badResp.push({ status: s, url: r.url().slice(0, 300), from: r.request().resourceType() });
  });
  pg.on("console", (m) => { if (m.type() === "error") cons.push(m.text().slice(0, 400)); });
  pg.on("pageerror", (e) => errs.push(String((e && e.stack) || e).slice(0, 1200)));

  const t0 = Date.now();
  await pg.goto(LIVE + "/?url=" + encodeURIComponent(TARGET), { waitUntil: "domcontentloaded", timeout: 60000 });

  // find the pane frame (any non-main frame), follow it for up to 100s
  let pane = null;
  const paneDeadline = Date.now() + 30000;
  while (Date.now() < paneDeadline && !pane) {
    for (const f of pg.frames()) { if (f !== pg.mainFrame() && f.url() && !f.url().startsWith("about:")) { pane = f; break; } }
    if (!pane) await new Promise((r) => setTimeout(r, 500));
  }
  console.log("pane: " + (pane ? pane.url().slice(0, 120) : "NONE"));

  const deadline = Date.now() + 100000;
  let lastUrl = "";
  while (Date.now() < deadline) {
    const frames = pg.frames().filter((f) => f !== pg.mainFrame());
    for (const f of frames) {
      const u = f.url();
      if (u !== lastUrl && (u.includes("authorize") || u.includes("outlook") || u.includes("login"))) {
        lastUrl = u;
        console.log("pane now at: " + u.slice(0, 160));
      }
    }
    // sample pane state
    for (const f of frames) {
      const st = await f.evaluate(() => ({
        title: document.title,
        href: location.href.slice(0, 220),
        inputs: document.querySelectorAll("input").length,
        forms: document.querySelectorAll("form").length,
        bodyLen: (document.body ? document.body.innerText.length : 0),
        bodyHead: (document.body ? document.body.innerText.slice(0, 200) : ""),
        ready: document.readyState,
      })).catch(() => null);
      if (st && (st.href.includes("authorize") || st.href.includes("outlook.live.com/mail"))) {
        const key = st.href.slice(0, 80);
        console.log("STATE " + key + " :: " + JSON.stringify(st).slice(0, 500));
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }

  const summary = {
    target: TARGET,
    elapsedMs: Date.now() - t0,
    navs: navs.slice(-40),
    badResp: badResp.slice(-60),
    consoleErrors: cons.slice(-40),
    pageErrors: errs.slice(-20),
  };
  writeFileSync(OUT, JSON.stringify(summary, null, 1));
  console.log("WROTE " + OUT);
  await browser.close();
}
main().catch((e) => { console.error("PROBE FAIL", e); process.exit(1); });
