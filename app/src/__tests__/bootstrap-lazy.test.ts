import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyLazy } from "../bootstrap/lazy";

const readOnce = (rel: string, marker: string, path: string): void => {
  const text = readFileSync(new URL(rel, import.meta.url), "utf8");
  const hits = text.split(marker).length - 1;
  if (hits !== 1) throw new Error(path + ": expected marker once, found " + hits + ": " + marker);
};
const readZero = (rel: string, marker: string, path: string): void => {
  const text = readFileSync(new URL(rel, import.meta.url), "utf8");
  if (text.includes(marker)) throw new Error(path + ": marker must be gone: " + marker);
};

function mkWorld() {
  const sent: unknown[] = [];
  const swListeners: ((ev: MessageEvent) => void)[] = [];
  const winListeners: Record<string, ((ev: Event) => void)[]> = {};
  const w = new EventTarget() as Record<string, unknown> & EventTarget;
  (w as Record<string, unknown>).addEventListener = (t: string, f: (ev: Event) => void) => {
    (winListeners[t] ??= []).push(f);
  };
  const ctl = { postMessage: (m: unknown) => sent.push(m) };
  (w as Record<string, unknown>).navigator = {
    serviceWorker: {
      controller: ctl,
      addEventListener: (t: string, f: (ev: MessageEvent) => void) => {
        if (t === "message") swListeners.push(f);
      },
    },
  };
  (w as Record<string, unknown>).__zlSwCtl = ctl;
  (w as Record<string, unknown>).eval = (code: string) => {
    (w as Record<string, unknown>).__evaled = code;
    (w as Record<string, unknown>).__zlLazyShims = {
      pageerr: (replay?: unknown[]) => {
        (w as Record<string, unknown>).__pageerrInstalled = (w as Record<string, unknown>).__pageerrInstalled === true;
        (w as Record<string, unknown>).__pageerrInstalled = true;
        (w as Record<string, unknown>).__pageerrReplay = replay ?? [];
      },
      update: (replay?: unknown[]) => {
        (w as Record<string, unknown>).__updateInstalled = true;
        (w as Record<string, unknown>).__updateReplay = replay ?? [];
      },
    };
  };
  const fireSw = (data: unknown, source?: unknown): void => {
    const ev = { data, source: source === undefined ? ctl : source } as unknown as MessageEvent;
    for (const f of swListeners) f(ev);
  };
  const fireWin = (type: string, ev: Event): void => {
    for (const f of winListeners[type] ?? []) f(ev);
  };
  return { w: w as Record<string, unknown>, sent, fireSw, fireWin };
}

describe("lazy shim channel (#821)", () => {
  it("installs nothing at boot; the first page error asks the SW for the pageerr payload once", () => {
    const { w, sent, fireWin } = mkWorld();
    applyLazy(w);
    expect(w.__pageerrInstalled).toBeUndefined();
    fireWin("error", Object.assign(new Event("error"), { message: "boom" }));
    expect(sent).toEqual([{ type: "zl:wantLazy", name: "pageerr" }]);
    fireWin("unhandledrejection", new Event("unhandledrejection"));
    expect(sent).toHaveLength(1);
  });

  it("evals the posted payload once, installs the named shim once, and replays stashed events", () => {
    const { w, fireWin, fireSw } = mkWorld();
    applyLazy(w);
    fireWin("error", Object.assign(new Event("error"), { message: "boom" }));
    fireWin("error", Object.assign(new Event("error"), { message: "boom2" }));
    fireSw({ type: "zl:lazy", name: "pageerr", code: "PAYLOAD" });
    expect(w.__evaled).toBe("PAYLOAD");
    expect(w.__pageerrInstalled).toBe(true);
    expect(w.__pageerrReplay).toHaveLength(2);
    fireSw({ type: "zl:lazy", name: "pageerr", code: "PAYLOAD2" });
    expect(w.__evaled).toBe("PAYLOAD");
    expect(w.__pageerrReplay).toHaveLength(2);
  });

  it("stashes zl:engineUpdate and installs the update shim when its payload arrives", () => {
    const { w, sent, fireSw } = mkWorld();
    applyLazy(w);
    fireSw({ type: "zl:engineUpdate", sha: "abc123" });
    expect(sent).toEqual([{ type: "zl:wantLazy", name: "update" }]);
    expect(w.__updateInstalled).toBeUndefined();
    fireSw({ type: "zl:lazy", name: "update", code: "PAYLOAD" });
    expect(w.__updateInstalled).toBe(true);
    expect(w.__updateReplay).toHaveLength(1);
    expect(((w.__updateReplay as unknown[])[0] as MessageEvent).data).toEqual({ type: "zl:engineUpdate", sha: "abc123" });
    fireSw({ type: "zl:engineUpdate", sha: "def456" });
    expect(sent).toHaveLength(1);
  });

  it("ignores SW messages from another source", () => {
    const { w, sent, fireSw } = mkWorld();
    applyLazy(w);
    fireSw({ type: "zl:lazy", name: "pageerr", code: "EVIL" }, { postMessage: () => undefined });
    expect(w.__evaled).toBeUndefined();
    expect(sent).toHaveLength(0);
  });
});

describe("bootstrap wiring pins (#821)", () => {
  it("identity/location/storage shims stay eager; update and pageErrors moved to the lazy channel", () => {
    readOnce("../bootstrap.ts", "runShim(\"lazy\", applyLazy, w);", "bootstrap.ts");
    readOnce("../bootstrap.ts", "runShim(\"storage\"", "bootstrap.ts");
    readOnce("../bootstrap.ts", "runShim(\"vloc\"", "bootstrap.ts");
    readOnce("../bootstrap.ts", "runShim(\"cookie\"", "bootstrap.ts");
    readZero("../bootstrap.ts", "runShim(\"update\"", "bootstrap.ts");
    readZero("../bootstrap.ts", "runShim(\"pageErrors\"", "bootstrap.ts");
    readZero("../bootstrap.ts", "applyUpdateNotice", "bootstrap.ts");
    readZero("../bootstrap.ts", "applyPageErrors", "bootstrap.ts");
    readOnce("../control.ts", "case \"zl:wantLazy\"", "control.ts");
  });
});
