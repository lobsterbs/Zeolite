/// <reference lib="webworker" />



declare const self: ServiceWorkerGlobalScope;

import { DIAG } from "./diag";
import { ZEOLITE_VERSION } from "./swstate";


const CHECK_MS = 5 * 60 * 1000;


export async function engineSha(): Promise<string | null> {
  const active = self.registration.active;
  const scriptUrl =
    active && active.scriptURL ? active.scriptURL : self.location.origin + "/sw.js";
  const res = await fetch(scriptUrl, { cache: "no-store" });
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}


export async function broadcastEngineUpdate(): Promise<void> {
  let sha: string | null = null;
  try {
    sha = await engineSha();
  } catch {
    /* honest: the broadcast still identifies the version */
  }
  const cs = await self.clients.matchAll({ type: "window" });
  for (const c of cs) {
    c.postMessage({ type: "zl:engineUpdate", sha, version: ZEOLITE_VERSION });
  }
}

let started = false;


export function startUpdateChecks(): void {
  if (started) return;
  started = true;
  try {
    self.registration.addEventListener("updatefound", () => {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "info",
        message: "new engine version found; installing (pages are notified; users reload to pick it up)",
      });
    });
  } catch {
    /* no registration object: nothing to poll */
  }
  
  const reg = self.registration;
  if (!reg || typeof reg.update !== "function") return;
  const check = (): void => {
    try {
      void reg.update().catch(() => {});
    } catch {
      /* registration vanished mid-life: nothing to poll */
    }
  };
  check();
  setInterval(check, CHECK_MS);
}
