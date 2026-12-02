/* Outlook live probe v2 (sprite-only): drive the LIVE pin-239 shell UI
   (fill the Home address input, Enter), follow the pane through the
   outlook.live.com/mail boot to the MSAL authorize page, and record
   navs, all >=400 responses, authorize/StartupData response statuses,
   console/page errors, and pane state snapshots. */
import { writeFileSync } from "node:fs";
import { chromium } from "/home/sprite/z-scope/suite/e2e/node_modules/playwright/index.mjs";

const LIVE = "https://lobsterbrowse-content-t189.onrender.com";
const TARGET = process.env.ZL_TARGET || "https://outlook.live.com/mail/";
const OUT = process.env.ZL_OUT || "/home/sprite/probe-outlook2-out.json";

async function main() {
  const browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const pg = await ctx.newPage();
  const navs = [];
  const badResp = [];
  const watchResp = [];
  const cons = [];
  const errs = [];
  pg.on("framenavigated", (f) => {
    try { navs.push({ frame: f === pg.mainFrame() ? "top" : "pane", url: f.url().slice(0, 500) }); } catch {}
  });
  pg.on("response", (r) => {
    const s = r.status();
    const u = r.url();
    if (s >= 400) badResp.push({ status: s, url: u.slice(0, 320), type: r.request().resourceType() });
    if (/authorize|StartupData|owa\/|token/i.test(u)) watchResp.push({ status: s, url: u.slice(0, 320), type: r.request().resourceType() });
  });
  pg.on("console", (m) => { if (m.type() === "error") cons.push(m.text().slice(0, 400)); });
  pg.on("pageerror", (e) => errs.push(String((e && e.stack) || e).slice(0, 1200)));

  const t0 = Date.now();
  await pg.goto(LIVE + "/", { waitUntil: "domcontentloaded", timeout: 60000 });
  await pg.waitForSelector("input", { timeout: 30000 });
  await pg.fill("input", TARGET);
  await pg.press("input", "Enter");
  console.log("submitted " + TARGET);

  const deadline = Date.now() + 150000;
  const states = [];
  let lastLog = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    for (const f of pg.frames()) {
      if (f === pg.mainFrame()) continue;
      const u = f.url();
      const st = await f.evaluate(() => ({
        title: document.title,
        href: location.href.slice(0, 260),
        inputs: document.querySelectorAll("input").length,
        forms: document.querySelectorAll("form").length,
        bodyLen: document.body ? document.body.innerText.length : 0,
        bodyHead: document.body ? document.body.innerText.slice(0, 160) : "",
        ready: document.readyState,
      })).catch(() => null);
      if (st && st.href && !st.href.startsWith("about:") && /authorize|outlook|login|mail/i.test(st.href)) {
        const key = st.href.slice(0, 90) + "|" + st.title;
        if (states[states.length - 1] !== key && Date.now() - lastLog > 1500) {
          states.push(key);
          lastLog = Date.now();
          console.log("PANE " + JSON.stringify(st).slice(0, 520));
        }
      }
    }
  }

  const summary = {
    target: TARGET,
    elapsedMs: Date.now() - t0,
    navs: navs.slice(-60),
    watchResp: watchResp.slice(-80),
    badResp: badResp.slice(-80),
    paneStates: states.slice(-30),
    consoleErrors: cons.slice(-40),
    pageErrors: errs.slice(-20),
  };
  writeFileSync(OUT, JSON.stringify(summary, null, 1));
  console.log("WROTE " + OUT);
  await browser.close();
}
main().catch((e) => { console.error("PROBE FAIL", e); process.exit(1); });
