import { NativeURL } from "./anchorshim";
import { applyPerfStackShim } from "./perfstack";

function installAncestorStandIn(w: Record<string, unknown>, ancPath?: string): void {
  let zlWin: Record<string, unknown> | undefined;
  try {
    const natParent = w.parent as Record<string, unknown> | undefined;
    if (!natParent || (natParent as object) === (w as object)) return;
    const natParentLoc = natParent.location as
      | {
          href: string;
          origin: string;
          protocol: string;
          host: string;
          hostname: string;
          port: string;
          pathname: string;
          search: string;
          hash: string;
          assign(u: string): void;
          replace(u: string): void;
          reload(): void;
        }
      | undefined;
    if (!natParentLoc || typeof natParentLoc.href !== "string") return;
    const voOf = (): string | null => {
      const m = w.__zlVO;
      if (typeof m !== "string" || m === "") return null;
      try {
        const u = new NativeURL(m);
        return /^https?:$/.test(u.protocol) ? u.origin : null;
      } catch {
        return null;
      }
    };

    const parentZl = (): Record<string, unknown> | null => {
      try {
        const pz = natParent.__zl as Record<string, unknown> | undefined;
        if (pz && typeof pz.href === "string") return pz;
      } catch {
      }
      return null;
    };

    let swAnc: [string, string, string] | null = null;
    if (typeof ancPath === "string" && ancPath.startsWith("/")) {
      try {
        const u = new NativeURL(ancPath, "https://zl-anc.invalid");
        swAnc = [u.pathname, u.search, u.hash];
      } catch {
      }
    }
    const pPath = (): string => {
      if (swAnc) return swAnc[0] + swAnc[1] + swAnc[2];
      const pz = parentZl();
      if (pz) {
        return (
          (typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname) +
          (typeof pz.search === "string" ? pz.search : natParentLoc.search) +
          (typeof pz.hash === "string" ? pz.hash : natParentLoc.hash)
        );
      }
      return natParentLoc.pathname + natParentLoc.search + natParentLoc.hash;
    };
    const hostOf = (vo: string): string => vo.slice(vo.indexOf("//") + 2);

    const zlLoc = {
      get href(): string {
        const vo = voOf();
        return vo !== null ? vo + pPath() : natParentLoc.href;
      },
      set href(v: string) {
        natParentLoc.href = v;
      },
      get origin(): string {
        return voOf() ?? natParentLoc.origin;
      },
      get protocol(): string {
        const vo = voOf();
        return vo !== null ? vo.split("//")[0] : natParentLoc.protocol;
      },
      get host(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo) : natParentLoc.host;
      },
      get hostname(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo).split(":")[0] : natParentLoc.hostname;
      },
      get port(): string {
        const vo = voOf();
        if (vo === null) return natParentLoc.port;
        const h = hostOf(vo);
        const c = h.indexOf(":");
        return c < 0 ? "" : h.slice(c + 1);
      },
      get pathname(): string {
        if (swAnc) return swAnc[0];
        const pz = parentZl();
        return pz && typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname;
      },
      get search(): string {
        if (swAnc) return swAnc[1];
        const pz = parentZl();
        return pz && typeof pz.search === "string" ? pz.search : natParentLoc.search;
      },
      get hash(): string {
        if (swAnc) return swAnc[2];
        const pz = parentZl();
        return pz && typeof pz.hash === "string" ? pz.hash : natParentLoc.hash;
      },
      assign(u: string): void {
        natParentLoc.assign(u);
      },
      replace(u: string): void {
        natParentLoc.replace(u);
      },
      reload(): void {
        natParentLoc.reload();
      },
      toString(): string {
        return (this as { href: string }).href;
      },
    } as unknown as Record<string, unknown>;
    zlWin = {
      get location(): unknown {
        return zlLoc;
      },
      set location(v: unknown) {
        natParentLoc.href = String(v);
      },
      closed: false,
      length: 0,
      postMessage(msg: unknown, targetOrigin: string, ...rest: unknown[]): void {
        (natParent.postMessage as ((...a: unknown[]) => void) | undefined)?.call(
          natParent,
          msg,
          targetOrigin,
          ...rest,
        );
      },
    } as unknown as Record<string, unknown>;
    zlWin.window = zlWin;
    zlWin.self = zlWin;
    zlWin.frames = zlWin;
    zlWin.parent = zlWin;
    zlWin.top = zlWin;
  } catch {
    return;
  }
  try {
    Object.defineProperty(w, "__zlAnc", {
      value: zlWin,
      configurable: true,
      enumerable: false,
    });
  } catch {
  }
}

function installSentinelLocation(w: Record<string, unknown>): void {
  try {
    const LP = (w as { Location?: { prototype?: Record<string, unknown> } }).Location
      ?.prototype;
    if (!LP) return;
    const view = (): Record<string, unknown> | null => {
      const z = (w as { __zl?: Record<string, unknown> }).__zl;
      return z && typeof (z as { href?: unknown }).href === "string" ? z : null;
    };
    const keys = [
      "href", "origin", "protocol", "host", "hostname", "port",
      "pathname", "search", "hash", "ancestorOrigins",
    ];
    for (const k of keys) {
      let nat: ((...a: unknown[]) => unknown) | undefined;
      try {
        const d = Object.getOwnPropertyDescriptor(LP, k);
        if (d && typeof d.get === "function") nat = d.get as (...a: unknown[]) => unknown;
      } catch {
      }
      try {
        Object.defineProperty(LP, k, {
          configurable: true,
          enumerable: true,
          get(this: unknown) {
            const z = view();
            if (z && Object.prototype.hasOwnProperty.call(z, k)) {
              const v = z[k];
              if (v !== undefined) return v;
            }
            return nat ? nat.call(this) : undefined;
          },
        });
      } catch {
      }
    }
  } catch {
  }
}

function installSentinelNative(w: Record<string, unknown>): void {
  try {
    const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator
      ?.prototype;
    if (NP) {
      try {
        Object.defineProperty(NP, "webdriver", {
          configurable: true,
          enumerable: true,
          get() {
            return false;
          },
        });
      } catch {
      }
    }
  } catch {
  }
  try {
    const DP = (w as { Document?: { prototype?: Record<string, unknown> } }).Document
      ?.prototype;
    if (DP) {
      let natDomain: ((...a: unknown[]) => unknown) | undefined;
      try {
        const d = Object.getOwnPropertyDescriptor(DP, "domain");
        if (d && typeof d.get === "function") natDomain = d.get as (...a: unknown[]) => unknown;
      } catch {
      }
      try {
        Object.defineProperty(DP, "domain", {
          configurable: true,
          enumerable: true,
          get(this: unknown) {
            const z = (w as { __zl?: Record<string, unknown> }).__zl;
            const hn = z && (z as { hostname?: unknown }).hostname;
            if (typeof hn === "string") return hn;
            return natDomain ? natDomain.call(this) : "";
          },
        });
      } catch {
      }
    }
  } catch {
  }
  try {
    const c = (w as { chrome?: Record<string, unknown> }).chrome;
    if (c && typeof c === "object" && "runtime" in c) {
      try {
        delete c.runtime;
      } catch {
      }
    }
  } catch {
  }
}

const RENAME_TOKENS =
  /\b(?:location|window|self|globalThis|document|top|parent|URL|documentURI|baseURI)\b/;

export function applyEvalShim(
  w: Record<string, unknown>,
  originMode?: "virtual" | "native",
  evalShim?: "on" | "off",
  evalProxy?: "on" | "off",
  load: (u: string) => Promise<unknown> = (u) => import(u),
  evalShimRenamer?: "on" | "off",
  evalRewrite?: "on" | "off",
  evalSentinel?: "on" | "off",

  ancPath?: string,
): void {

  if (originMode !== "virtual") return;

  try {
    const zl = (w as { __ZL?: { perfStack?: string } }).__ZL;
    if (zl && zl.perfStack === "on") applyPerfStackShim(w);
  } catch {
  }
  const pageShim = evalShim === "on";

  if (!pageShim && evalShimRenamer !== "on" && evalRewrite !== "on") return;
  if (w.__zlEvalShim) return;

  try {
    const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator
      ?.prototype as Record<string, unknown> | undefined;
    if (NP && "bluetooth" in NP) delete NP.bluetooth;
  } catch {
  }
  const nat = w.eval;
  if (typeof nat !== "function") return;

  let src = "";
  try {
    const cs = (w.document as { currentScript?: { src?: string } } | undefined)?.currentScript;
    if (cs && typeof cs.src === "string" && cs.src !== "") src = cs.src;
  } catch {
    return;
  }
  if (!src) return;

  if (evalRewrite === "on") {
    const stub = (a: unknown): unknown => a;
    try {
      Object.defineProperty(w, "__zlRG", {
        value: stub,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        w.__zlRG = stub;
      } catch {
      }
    }
  }

  try {
    const doc = w.document as
      | {
          head?: { appendChild?: (n: unknown) => void } | null;
          createElement?: (
            t: string,
          ) => { setAttribute?: (k: string, v: string) => void } | null;
        }
      | undefined;
    const head = doc?.head;
    const mk = doc?.createElement;
    if (
      head &&
      typeof head.appendChild === "function" &&
      typeof mk === "function"
    ) {
      const link = mk.call(doc, "link");
      if (link && typeof link.setAttribute === "function") {
        link.setAttribute("rel", "preload");
        link.setAttribute("as", "fetch");
        link.setAttribute("crossorigin", "anonymous");
        link.setAttribute("href", new URL("rewriter_wasm_bg.wasm", src).href);
        head.appendChild(link);
      }
    }
  } catch {

  }
  try {
    load(new URL("evalrw.js", src).href).catch(() => {});
  } catch {
    return;
  }

  let frame = false;
  try {
    const t = (w as { top?: unknown }).top;
    frame = t !== undefined && w !== t;
  } catch {
  }

  let remintCP: ((name: string, rules: unknown) => { createScript?: (s: unknown) => unknown } | undefined) | undefined;
  try {
    const tt0 = (w as { trustedTypes?: { createPolicy?: unknown } }).trustedTypes;
    if (tt0 && typeof tt0.createPolicy === "function") {
      remintCP = tt0.createPolicy.bind(tt0) as typeof remintCP;
    }
  } catch {
  }
  let remintPolicy: { createScript: (s: unknown) => unknown } | null | undefined;

  let remintSeq = 0;
  try {
    const tt = (w as { trustedTypes?: Record<string, unknown> }).trustedTypes;

    if ((pageShim || evalProxy === "on") && tt && typeof tt.createPolicy === "function") {
      const natCP = tt.createPolicy.bind(tt);
      const wrappedCP = new Proxy(tt.createPolicy, {
        apply(_target: unknown, _thisArg: unknown, args: unknown[]) {
          const policy = Reflect.apply(natCP, tt, args) as Record<string, unknown> | undefined;
          if (!policy || typeof policy.createScript !== "function") return policy;
          const natCS = (policy.createScript as (...a: unknown[]) => unknown).bind(policy);
          const wrappedCS = new Proxy(policy.createScript, {
            apply(_t: unknown, _ia: unknown, csArgs: unknown[]) {
              const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
              const src = csArgs[0];
              if (typeof src !== "string" || typeof rg !== "function") {
                return Reflect.apply(natCS, policy, csArgs);
              }
              let renamed: string;
              try {
                renamed = rg(src, frame);
              } catch {
                return Reflect.apply(natCS, policy, csArgs);
              }
              try {
                return Reflect.apply(natCS, policy, [renamed, ...csArgs.slice(1)]);
              } catch (e) {
                if (e instanceof SyntaxError) return Reflect.apply(natCS, policy, csArgs);
                throw e;
              }
            },
          });
          return new Proxy(policy, {
            get(pt: Record<string, unknown>, prop: string | symbol) {
              if (prop === "createScript") return wrappedCS;
              return Reflect.get(pt, prop);
            },
          });
        },
      });

      Object.defineProperty(tt, "createPolicy", { value: wrappedCP, configurable: true });
    }
  } catch {

  }

  try {
    const natF = w.Function as ((...a: unknown[]) => unknown) | undefined;
    if (pageShim && typeof natF === "function") {
      const renameFArgs = (args: unknown[]): unknown[] => {
        const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
        if (typeof rg !== "function") return args;
        for (let i = 0; i + 1 < args.length; i++) {
          if (typeof args[i] !== "string" || RENAME_TOKENS.test(args[i] as string)) {
            return args;
          }
        }
        const body = args[args.length - 1];
        if (typeof body !== "string") return args;
        let renamed: string;
        try {
          renamed = rg(body, frame);
        } catch {
          return args;
        }
        return args.slice(0, -1).concat(renamed);
      };
      const wrappedF = new Proxy(natF, {
        apply(target: typeof natF, _thisArg: unknown, args: unknown[]) {
          const ra = renameFArgs(args);
          if (ra === args) return Reflect.apply(target, w, args);
          try {
            return Reflect.apply(target, w, ra);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
            throw e;
          }
        },
        construct(target: typeof natF, args: unknown[]) {
          const ra = renameFArgs(args);
          if (ra === args) return Reflect.construct(target, args);
          try {
            return Reflect.construct(target, ra);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.construct(target, args);
            throw e;
          }
        },
      });
      const natDesc = Object.getOwnPropertyDescriptor(w, "Function");
      Object.defineProperty(w, "Function", {
        value: wrappedF,
        writable: true,
        configurable: true,
        enumerable: natDesc?.enumerable ?? false,
      });
    }
  } catch {

  }

  if (evalProxy === "on" || evalSentinel === "on") installAncestorStandIn(w, ancPath);
  if (evalSentinel === "on") {
    installSentinelLocation(w);
    installSentinelNative(w);
  }
  if (evalProxy !== "on") return;
  const wrapped = new Proxy(nat, {
    apply(target: typeof nat, _thisArg: unknown, args: unknown[]) {
      const rg = w.__zlRG as
        | ((js: string, frame?: boolean, sentinel?: boolean) => string)
        | undefined;
      const s = args[0];
      if (typeof s !== "string") {

        try {
          const tt = (w as { trustedTypes?: { isScript?: (v: unknown) => boolean } }).trustedTypes;
          if (
            tt &&
            typeof tt.isScript === "function" &&
            tt.isScript(s) &&
            typeof rg === "function" &&
            typeof remintCP === "function"
          ) {
            const src = String(s);
            const renamed = rg(src, frame, w.__zlAnc !== undefined);
            if (remintPolicy === undefined) {
              try {

                const p = remintCP("__zl_rg_" + ++remintSeq, {
                  createScript: (x: unknown) => x,
                });
                remintPolicy =
                  p && typeof p.createScript === "function"
                    ? (p as { createScript: (s: unknown) => unknown })
                    : null;
              } catch {
                remintPolicy = null;
              }
            }
            if (remintPolicy) {
              const minted = remintPolicy.createScript(renamed);
              try {
                return Reflect.apply(target, w, [minted, ...args.slice(1)]);
              } catch (e) {
                if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
                throw e;
              }
            }
          }
        } catch {}
        return Reflect.apply(target, w, args);
      }
      if (typeof rg !== "function") {
        return Reflect.apply(target, w, args);
      }

      if (!RENAME_TOKENS.test(s)) return Reflect.apply(target, w, args);
      let renamed: string;
      try {

        renamed = rg(s, frame, w.__zlAnc !== undefined);
      } catch {
        return Reflect.apply(target, w, args);
      }
      try {
        return Reflect.apply(target, w, [renamed, ...args.slice(1)]);
      } catch (e) {

        if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
        throw e;
      }
    },
  });

  try {
    Object.defineProperty(w, "__zlEvalShim", { value: true, configurable: true });
  } catch {
    return;
  }
  try {
    w.eval = wrapped;
  } catch {
    try {
      Object.defineProperty(w, "__zlEvalShim", { value: false, configurable: true });
    } catch {

    }
  }
}
