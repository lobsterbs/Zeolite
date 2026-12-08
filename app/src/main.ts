

import { ZeoliteEngine } from "./engine";

const status = document.getElementById("zl-status")!;
const frame = document.getElementById("zl-frame") as HTMLIFrameElement;

const target = new URLSearchParams(location.search).get("url");


const TOP_LEVEL_HOSTS = ["accounts.google.com"];
function wantsTopLevel(u: string): boolean {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return TOP_LEVEL_HOSTS.some((x) => h === x || h.endsWith("." + x));
  } catch {
    return false;
  }
}


const BOOT_KEY = "zl:boot-reload";

if (!target) {
  status.textContent = "Zeolite engine. Append ?url=<target> to embed.";
} else {
  void (async () => {
    status.textContent = "Starting engine...";
    const engine = new ZeoliteEngine();
    let controlled = false;
    try {
      controlled = await engine.init();
    } catch (err) {
      status.textContent = "Service worker registration failed: " + String(err);
      return;
    }
    if (!controlled) {
      let store: Storage | null = null;
      try {
        store = sessionStorage;
      } catch {
        
      }
      if (!store) {
        status.textContent =
          "This page cannot be controlled in this context. Open it in a normal tab.";
        return;
      }
      if (store.getItem(BOOT_KEY) === "1") {
        status.textContent =
          "The engine could not take control of this page. Reload to retry.";
        return;
      }
      store.setItem(BOOT_KEY, "1");
      
      location.reload();
      return;
    }
    try {
      sessionStorage.removeItem(BOOT_KEY);
    } catch {
      /* sandboxed: the boot key was never set */
    }
    // Rehydrate persisted per-site toggles into the fresh SW.
    try {
      const disabled = JSON.parse(localStorage.getItem("zl:disabled-sites") ?? "[]") as string[];
      for (const site of disabled) await engine.setSiteRoute(site, false);
    } catch { /* nothing persisted */ }
    status.style.display = "none";
    frame.style.display = "block";
    
    try {
      const route = await engine.navigateOpaque(target);
      if (wantsTopLevel(target)) {
        // Same tab, same engine, one navigation: the destination document
        // itself becomes the top document.
        location.assign(route);
        return;
      }
      frame.src = route;
    } catch (err) {
      frame.style.display = "none";
      status.style.display = "block";
      status.textContent = "Opaque navigation failed: " + String(err);
    }
  })();
}
