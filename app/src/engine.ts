

import { encodeDest, setScheme } from "./codec";


export function swScriptUrl(pageSearch: string): string {
  const raw = new URLSearchParams(pageSearch).get("ttfb");
  if (raw === null || !/^\d+$/.test(raw)) return "/sw.js";
  return "/sw.js?ttfb=" + raw;
}

export interface EngineConfig {
  /** Wisp endpoint; defaults to wss(s)://<engine-origin>/wisp/. */
  wispUrl?: string;
  
  pathScheme?: "b64u";
  /** Path prefix for the b64u scheme. Default "/j/". */
  pathPrefix?: string;
  
  profile?: string;
  
  httpsUpgrade?: boolean;
  
  spoolUploads?: boolean;
}

export class ZeoliteEngine {
  private config: Required<Pick<EngineConfig, "pathScheme" | "pathPrefix" | "profile">> & EngineConfig = {
    pathScheme: "b64u",
    pathPrefix: "/j/",
    profile: "default",
  };

  
  async init(config: EngineConfig = {}): Promise<boolean> {
    this.config = { ...this.config, ...config };
    
    setScheme(this.config.pathPrefix);

    
    const reg = await navigator.serviceWorker.register(swScriptUrl(typeof location === "undefined" ? "" : location.search), { scope: "/", type: "module" });
    await navigator.serviceWorker.ready;

    let tries = 0;
    while (!navigator.serviceWorker.controller && tries++ < 50) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!navigator.serviceWorker.controller) {
      
      
      // fail visibly - init() reports the missing control honestly.
      return false;
    }
    
    const ack = await this.post({
      type: "zl:config",
      prefix: this.config.pathPrefix,
      httpsUpgrade: this.config.httpsUpgrade,
      
      ...(this.config.spoolUploads === undefined ? {} : { spoolUploads: this.config.spoolUploads }),
    });
    return ack.ok === true;
  }

  
  navigate(target: string): string {
    return encodeDest(target);
  }

  
  async navigateOpaque(target: string): Promise<string> {
    const r = (await this.post({ type: "zl:mint", dest: target })) as {
      ok: boolean;
      route?: string;
      codec?: "keyed" | "legacy";
      error?: string;
    };
    if (!r.ok || typeof r.route !== "string") {
      throw new Error("zl:mint refused: " + (r.error ?? "no reply"));
    }
    return r.route;
  }

  /** Enable/disable interception for one site. */
  async setSiteRoute(site: string, enabled: boolean): Promise<void> {
    
    const ack = await this.post({ type: "zl:siteRoute", site, enabled });
    if (!ack.ok) {
      throw new Error("engine rejected zl:siteRoute: " + (ack.error ?? "not acknowledged"));
    }
    
    // the durable brain).
    const key = "zl:disabled-sites";
    const cur = new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
    if (enabled) cur.delete(site);
    else cur.add(site);
    localStorage.setItem(key, JSON.stringify([...cur]));
  }

  /** Uninstall: SW unregisters, caches drop, no state survives. */
  async teardown(): Promise<void> {
    const ctl = navigator.serviceWorker.controller;
    if (ctl) {
      await new Promise<void>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ctl.postMessage({ type: "zl:teardown" }, [ch.port2]);
        
        setTimeout(resolve, 3000);
      });
    }
    localStorage.removeItem("zl:origins");
    localStorage.removeItem("zl:disabled-sites");
  }

  /** PostMessage with a reply port; resolves on acknowledgement. */
  private post(msg: unknown): Promise<{ ok: boolean; error?: string }> {
    const ctl = navigator.serviceWorker.controller;
    if (!ctl) return Promise.resolve({ ok: false, error: "no controller" });
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (v: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ch.port1.close();
        resolve(v);
      };
      ch.port1.onmessage = (e) => settle(e.data as { ok: boolean; error?: string });
      ctl.postMessage(msg, [ch.port2]);
      timer = setTimeout(() => settle({ ok: false, error: "timeout" }), 5000);
    });
  }
}

export type { ZeoliteEngine as default };

