

import { buildRegex, matchPositions, stepOrdinal } from "./find-core";

interface FindLoadMessage {
  type: "zl:findLoad";
  cmd: "find" | "next" | "prev" | "clear";
  pattern?: string;
  options?: { caseSensitive?: boolean; wholeWord?: boolean; wrap?: boolean };
}

type FindReply = {
  ok: boolean;
  matches: number;
  
  ordinal: number;
  
  highlight: "css-highlights" | "none";
  error?: string;
};

const G = window as unknown as Record<string, unknown>;


if (typeof G.__zlFind !== "function") {
  const HL_ALL = "__zl_find";
  const HL_CUR = "__zl_cur";
  const STYLE_ID = "__zl-find-style";

  
  const cssHigh = (CSS as unknown as {
    highlights?: { set(k: string, v: unknown): void; delete(k: string): boolean };
  }).highlights;
  const HighlightCtor = (globalThis as unknown as {
    Highlight?: new (...ranges: Range[]) => { priority?: number };
  }).Highlight;
  const canPaint = !!cssHigh && typeof HighlightCtor === "function";

  let ranges: Range[] = [];
  let ord = -1;

  function replyBase(): { matches: number; ordinal: number; highlight: FindReply["highlight"] } {
    return {
      matches: ranges.length,
      ordinal: ord + 1,
      highlight: canPaint ? "css-highlights" : "none",
    };
  }

  function paint(): void {
    const H = HighlightCtor;
    if (!cssHigh || !H) return;
    cssHigh.delete(HL_ALL);
    cssHigh.delete(HL_CUR);
    if (ranges.length) cssHigh.set(HL_ALL, new H(...ranges));
    const cur = ranges[ord];
    if (cur) {
      const h = new H(cur);
      
      h.priority = 1;
      cssHigh.set(HL_CUR, h);
    }
  }

  function ensureStyle(): void {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID;
    s.textContent =
      "::highlight(__zl_find){background-color:#ffe17d;color:#000}" +
      "::highlight(__zl_cur){background-color:#ff9632;color:#000}";
    (document.head || document.documentElement).appendChild(s);
  }

  function scrollCurrent(): void {
    const r = ranges[ord];
    if (!r) return;
    try {
      const el = r.startContainer.parentElement;
      (el ?? (document.scrollingElement as Element | null))?.scrollIntoView({ block: "center" });
    } catch { /* detached range: nothing to scroll */ }
  }

  function collectTexts(root: Node, acc: Text[]): void {
    /* 4 = NodeFilter.SHOW_TEXT; skip the non-rendered text holders. */
    const tw = document.createTreeWalker(root, 4, {
      acceptNode(n: Node) {
        const p = (n as Text).parentElement;
        if (p && /^(script|style|noscript|template)$/i.test(p.localName)) return 2;
        return 1;
      },
    });
    for (let n = tw.nextNode(); n; n = tw.nextNode()) acc.push(n as Text);
    
    const te = document.createTreeWalker(root, 1, null);
    for (let n = te.nextNode(); n; n = te.nextNode()) {
      const sr = (n as Element).shadowRoot;
      if (sr) collectTexts(sr, acc);
    }
  }

  function find(pattern: string, options: { caseSensitive?: boolean; wholeWord?: boolean }): FindReply {
    
    ranges = [];
    ord = -1;
    const re = buildRegex(pattern, options);
    if (re) {
      const acc: Text[] = [];
      collectTexts(document, acc);
      for (const t of acc) {
        for (const p of matchPositions(t.data, re)) {
          const r = document.createRange();
          r.setStart(t, p);
          r.setEnd(t, p + pattern.length);
          ranges.push(r);
        }
      }
    }
    if (ranges.length) {
      ord = 0;
      if (canPaint) ensureStyle();
      paint();
      scrollCurrent();
    } else {
      paint();
    }
    return { ok: true, ...replyBase() };
  }

  function move(dir: 1 | -1, wrap: boolean): FindReply {
    const n = stepOrdinal(ord, ranges.length, dir, wrap);
    if (n >= 0) ord = n;
    if (ranges.length) {
      paint();
      scrollCurrent();
    }
    return { ok: true, ...replyBase() };
  }

  function clear(): FindReply {
    ranges = [];
    ord = -1;
    paint();
    return { ok: true, ...replyBase() };
  }

  G.__zlFind = (ev: MessageEvent): void => {
    const m = ev.data as FindLoadMessage;
    if (!m || m.type !== "zl:findLoad") return;
    
    const port = ev.ports && ev.ports[0];
    if (!port) return;
    const fail = (error: string): FindReply => ({ ok: false, matches: 0, ordinal: 0, highlight: canPaint ? "css-highlights" : "none", error });
    let res: FindReply;
    try {
      if (m.cmd === "find") res = find(String(m.pattern ?? ""), m.options ?? {});
      else if (m.cmd === "next") res = move(1, m.options?.wrap !== false);
      else if (m.cmd === "prev") res = move(-1, m.options?.wrap !== false);
      else if (m.cmd === "clear") res = clear();
      else res = fail("bad cmd");
    } catch (err) {
      res = fail(String(err));
    }
    port.postMessage(res);
  };
}
