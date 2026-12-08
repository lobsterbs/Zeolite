

import type { ScopedStorages } from "./storage";
import { applyCookieStore } from "./cookiestore";

/* The real channel the wrapper forwards to. */
interface RealChannel {
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onmessageerror: ((ev: MessageEvent) => unknown) | null;
  postMessage(message: unknown): void;
  close(): void;
  addEventListener(type: string, listener: unknown, options?: unknown): void;
  removeEventListener(type: string, listener: unknown, options?: unknown): void;
  dispatchEvent(event: Event): boolean;
}

type StorageHandler = (ev: StorageEvent) => unknown;

export function applyIsolation(
  w: Record<string, unknown>,
  P: string,
  st: ScopedStorages,
): void {
  /* ---- storage events ---------------------------------------------- */
  
  if (st.installed) {
    const add = w.addEventListener as
      | ((t: string, l: unknown, o?: unknown) => void)
      | undefined;
    const rem = w.removeEventListener as
      | ((t: string, l: unknown, o?: unknown) => void)
      | undefined;
    if (typeof add === "function" && typeof rem === "function") {
      
      type Reg = { h: StorageHandler; once: boolean };
      const handlers = new Map<unknown, Map<boolean, Reg>>();
      const capOf = (o?: unknown): boolean =>
        !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);
      const onceOf = (o?: unknown): boolean =>
        !!o && typeof o === "object" && !!(o as { once?: unknown }).once;
      const drop = (l: unknown, cap: boolean): void => {
        const m = handlers.get(l);
        if (m) {
          m.delete(cap);
          if (!m.size) handlers.delete(l);
        }
      };
      let onstorage: StorageHandler | null = null;
      const wrappedAdd = (t: string, l: unknown, o?: unknown): void => {
        
        if (t === "storage") {
          const h: StorageHandler | null =
            typeof l === "function"
              ? (l as StorageHandler)
              : l !== null &&
                  typeof l === "object" &&
                  typeof (l as EventListenerObject).handleEvent === "function"
                ? (ev) => (l as EventListenerObject).handleEvent(ev)
                : null;
          if (h) {
            const cap = capOf(o);
            let byCap = handlers.get(l);
            if (!byCap) {
              byCap = new Map();
              handlers.set(l, byCap);
            }
            if (!byCap.has(cap)) byCap.set(cap, { h, once: onceOf(o) });
            const sig =
              !!o && typeof o === "object" ? (o as { signal?: AbortSignal }).signal : undefined;
            if (sig) {
              try {
                sig.addEventListener("abort", () => drop(l, cap));
              } catch {
                
              }
            }
            return;
          }
        }
        add(t, l, o);
      };
      const wrappedRem = (t: string, l: unknown, o?: unknown): void => {
        if (t === "storage") {
          drop(l, capOf(o));
          return;
        }
        rem(t, l, o);
      };
      
      let interceptOk = true;
      try {
        Object.defineProperty(w, "addEventListener", {
          value: wrappedAdd,
          configurable: true,
        });
      } catch {
        interceptOk = false;
      }
      try {
        Object.defineProperty(w, "removeEventListener", {
          value: wrappedRem,
          configurable: true,
        });
      } catch {
        interceptOk = false;
      }
      try {
        Object.defineProperty(w, "onstorage", {
          get: () => onstorage,
          set: (fn: unknown) => {
            onstorage =
              typeof fn === "function" ? (fn as StorageHandler) : null;
          },
          configurable: true,
        });
      } catch {
        
      }
      if (interceptOk) {
        
        add("storage", (ev: Event) => {          const e = ev as StorageEvent;
          if (
            typeof e.key !== "string" ||
            !e.key.startsWith(P)
          ) {
            return; // another virtual site's write, or an engine-own key: dropped
          }
          const area =
            e.storageArea === st.realLocal
              ? st.scopedLocal
              : e.storageArea === st.realSession
                ? st.scopedSession
                : st.scopedLocal;
          const init: StorageEventInit = {
            key: e.key.slice(P.length),
            newValue: e.newValue,
            oldValue: e.oldValue,
            storageArea: area,
          };
          try {
            init.url = (w.location as Location | undefined)?.href ?? "";
          } catch {
            init.url = "";
          }
          let fake: StorageEvent;
          try {
            fake = new StorageEvent("storage", init);
          } catch {
            
            fake = { type: "storage", ...init } as unknown as StorageEvent;
          }
          if (onstorage) {
            try {
              onstorage(fake);
            } catch {
              /* a page handler threw: not ours to surface */
            }
          }
          for (const [l, byCap] of [...handlers.entries()]) {
            for (const [cap, reg] of [...byCap.entries()]) {
              try {
                reg.h(fake);
              } catch {
                /* ditto */
              }
              if (reg.once) drop(l, cap);
            }
          }
        });
      } else {
        
        try {
          Object.defineProperty(w, "addEventListener", {
            value: add,
            configurable: true,
          });
        } catch {
          /* nothing more to try */
        }
        try {
          Object.defineProperty(w, "removeEventListener", {
            value: rem,
            configurable: true,
          });
        } catch {
          /* nothing more to try */
        }
      }
    }
  }

  /* ---- window.name --------------------------------------------------- */
  {
    const SS = st.scopedSession;
    if (SS) {
      const KEY = "__zl-name";
      let nm = "";
      try {
        const cur = SS.getItem(KEY);
        nm = cur ?? "";
        if (cur === null) {
          
          try {
            const fe = (w as { frameElement?: Element | null }).frameElement;
            const attr = fe?.getAttribute("name") ?? "";
            if (attr) nm = attr;
          } catch {
            /* frameElement unreadable (cross-origin): empty start */
          }
        }
      } catch {
        /* storage threw: name starts empty */
      }
      try {
        Object.defineProperty(w, "name", {
          get: () => nm,
          set: (v: unknown) => {
            nm = typeof v === "string" ? v : String(v ?? "");
            try {
              SS.setItem(KEY, nm);
            } catch {
              /* quota: the in-memory value still holds */
            }
          },
          configurable: true,
        });
      } catch {
        /* read-only: window.name stays native (documented) */
      }
    }
  }

  /* ---- BroadcastChannel ----------------------------------------------- */
  {
    const BC = w.BroadcastChannel as
      | (new (name: string) => RealChannel)
      | undefined;
    if (typeof BC === "function") {
      
      const BCtor: new (name: string) => RealChannel = BC;
      
      class ScopedChannel extends BCtor {
        private readonly visible: string;
        constructor(name: string) {
          super(P + name);
          this.visible = name;
          
          Object.defineProperty(this, "name", {
            configurable: true,
            get: () => this.visible,
          });
        }
      }
      try {
        Object.defineProperty(w, "BroadcastChannel", {
          value: ScopedChannel,
          configurable: true,
        });
      } catch {
        /* read-only: channels stay native (documented) */
      }
    }
  }

  /* ---- cookieStore ----------------------------------------------------- */
  
  try {
    delete (w as unknown as Record<string, unknown>).cookieStore;
  } catch {
    /* not configurable: the defineProperty below may still apply */
  }
  try {
    const store = applyCookieStore(P.slice(3, -1), w);
    if (store) {
      Object.defineProperty(w, "cookieStore", {
        get: () => store,
        set: () => {
          /* native cookieStore is a readonly accessor: ignore writes */
        },
        configurable: true,
        enumerable: true,
      });
    }
  } catch {
    /* read-only: stays native (documented) */
  }
}
