

import { swc } from "./siteid";

export interface FacadeRecord {
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  sameSite?: string;
  /** Epoch ms, 0 for a session cookie. */
  expires?: number;
}

interface ChangeEv {
  type: "change";
  changed: Array<{ name: string; value: string }>;
  deleted: Array<{ name: string; value: string }>;
}

type ChangeHandler = (ev: ChangeEv) => void;


export function applyCookieStore(
  site: string,
  _w: Record<string, unknown>,
): Record<string, unknown> | null {
  const ctl = swc();
  if (!ctl || !site) return null;
  let cur = "";
  let seq = 0;
  let onchg: ChangeHandler | null = null;
  const subs = new Set<ChangeHandler>();
  const waiting = new Map<number, (r: { items?: FacadeRecord[] }) => void>();
  const ch = new MessageChannel();
  ctl.postMessage({ type: 'zl:docCookie' }, [ch.port2]);
  const fire = (next: string): void => {
    const prev = cur;
    cur = next;
    if ((onchg === null && !subs.size) || prev === next) return;
    const of_ = (s: string): Array<[string, string]> =>
      s ? (s.split("; ") as string[]).map((p) => [p.slice(0, p.indexOf("=")), p] as [string, string]) : [];
    const a = of_(prev);
    const b = of_(next);
    const changed: Array<{ name: string; value: string }> = [];
    const deleted: Array<{ name: string; value: string }> = [];
    for (const [n, p] of b) {
      const old = a.find((e) => e[0] === n);
      if (!old || old[1] !== p) changed.push({ name: n, value: p.slice(n.length + 1) });
    }
    for (const [n, p] of a) {
      if (!b.some((e) => e[0] === n)) deleted.push({ name: n, value: p.slice(n.length + 1) });
    }
    if (!changed.length && !deleted.length) return;
    const ev: ChangeEv = { type: "change", changed, deleted };
    if (onchg) onchg(ev);
    for (const h of [...subs]) h(ev);
  };
  ch.port1.onmessage = (ev) => {
    const d = ev.data as { cookie?: string; items?: FacadeRecord[]; rid?: number; ok?: boolean; error?: string };
    if (typeof d.cookie === "string") fire(d.cookie);
    if (typeof d.rid === "number") {
      const res = waiting.get(d.rid);
      if (res) {
        waiting.delete(d.rid);
        res(d);
      }
    }
  };
  
  const send = (cs: Record<string, unknown>): Promise<{ ok?: boolean; error?: string; items?: FacadeRecord[] }> =>
    new Promise((res) => {
      const rid = ++seq;
      waiting.set(rid, res);
      ch.port1.postMessage({ cs: { ...cs, rid } });
    });
  
  const expectOk = (r: { ok?: boolean; error?: string }): void => {
    if (r.ok === false) throw new TypeError(r.error || "rejected");
  };
  const norm = (i: FacadeRecord): FacadeRecord => ({
    name: i.name,
    value: i.value,
    path: i.path,
    secure: i.secure,
    sameSite: i.sameSite,
    expires: i.expires,
  });
  
  const nameOf = (a: unknown): string | undefined =>
    typeof a === "string" ? a : a && typeof a === "object" && "name" in a ? String((a as { name: unknown }).name) : undefined;
  return {
    async get(name: unknown): Promise<FacadeRecord | null> {
      const items = (await send({ op: "getAll" })).items ?? [];
      const n = nameOf(name);
      return items.find((i) => i.name === n) ?? null;
    },
    async getAll(name?: unknown): Promise<FacadeRecord[]> {
      const n = name === undefined ? undefined : nameOf(name);
      const items = (await send({ op: "getAll" })).items ?? [];
      return items.filter((i) => n === undefined || i.name === n).map(norm);
    },
    async set(a: unknown, b?: unknown): Promise<void> {
      const init =
        typeof a === "string"
          ? b === undefined
            ? { name: a }
            : { name: a, value: String(b) }
          : ((a as Record<string, unknown>) ?? {});
      expectOk(await send({ op: "set", init }));
    },
    async delete(a: unknown): Promise<void> {
      const init = typeof a === "string" ? { name: a } : ((a as Record<string, unknown>) ?? {});
      expectOk(await send({ op: "delete", init }));
    },
    get onchange(): ChangeHandler | null {
      return onchg;
    },
    set onchange(h: ChangeHandler | null) {
      onchg = typeof h === "function" ? h : null;
    },
    addEventListener(t: string, h: ChangeHandler): void {
      if (t === "change" && typeof h === "function") subs.add(h);
    },
    removeEventListener(t: string, h: ChangeHandler): void {
      if (t === "change") subs.delete(h);
    },
  };
}
