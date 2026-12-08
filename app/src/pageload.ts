

import { keyedSiteToken } from "./codec";
import { fnv1a, pageOrigin } from "./bootstrap/siteid";


export function siteToken(dest: string): string {
  const origin = pageOrigin(dest) || "unknown";
  return keyedSiteToken(origin) ?? fnv1a(origin);
}


export function vPath(dest: string): string {
  try {
    const u = new URL(dest);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.pathname + u.search + u.hash;
  } catch {
    return "";
  }
}


export const SPA404_WATCHER =
  "(function(){function q(){try{var m=/\\b404\\b|\\bnot found\\b/i;" +
  'var t=document.title||"";var h=document.querySelector("h1,h2");' +
  'if(m.test(t)||(h&&m.test(h.textContent||"")))' +
  '(globalThis.__zlSwCtl||navigator.serviceWorker.controller).postMessage({type:"zl:spa404"})}catch(e){}}' +
  "function s(){setTimeout(q,800);setTimeout(q,2500)}" +
  'if(document.readyState==="complete")s();else addEventListener("load",s)})();';


export const BLOCKED_NOTICE_WATCHER =
  "(function(){try{" +
  "var seen=new Set();" +
  "var ns=navigator.serviceWorker;if(ns&&ns.addEventListener)ns.addEventListener(\"message\",function(e){" +
  "var d=e&&e.data?e.data:null;if(!d||d.type!==\"zl:blockedNotice\")return;" +
  "var u=String(d.dest||\"\");if(!u||seen.has(u))return;" +
  "if(seen.size>=64){var f=seen.values().next().value;if(f!==undefined)seen.delete(f)}" +
  "seen.add(u);" +
  "var by=String(d.by||\"engine\");" +
  "console.warn(\"[zeolite] blocked by \"+by+\": \"+u+\" (retry storms expected)\");" +
  "});}catch(e){}})();";


export const ANCHOR_DL_WATCHER =
  '(function(){function h(ev){try{var t=(ev.composedPath?ev.composedPath()[0]:ev.target);' +
  'while(t&&t.nodeName!=="A"&&t.nodeName!=="AREA")t=t.parentElement;if(!t)return;' +
  'var d=t.getAttribute("download");if(d===null)return;' +
  'var u=new URL(t.getAttribute("href")||"",document.baseURI);' +
  'if(u.origin!==location.origin)return;' +
  '(globalThis.__zlSwCtl||navigator.serviceWorker.controller).postMessage({type:"zl:dlIntent",url:u.href,filename:String(d).slice(0,512)})' +
  '}catch(e){}}' +
  'document.addEventListener("click",h,true)})();';


export function bscframeDoc(dest: string): boolean {
  try {
    return new URL(dest).pathname === "/_/bscframe";
  } catch {
    return false;
  }
}


export function initScript(dest: string, fpScript: string | null, locationOrigin: "native" | "virtual" = "native", evalShim: "on" | "off" = "off", evalProxy: "on" | "off" = "off", queryRoutesOn = false, evalShimRenamer: "on" | "off" = "off", evalRewrite: "on" | "off" = "off", evalSentinel: "on" | "off" = "off", perfStack: "on" | "off" = "off", ancPath = "", rawFrame: "on" | "off" = "off"): string {
  const virtualPath = vPath(dest);
  let hash = "";
  try {
    hash = new URL(dest).hash;
  } catch {
    /* opaque destinations have no page fragment */
  }
  
  const fragmentFix = hash
    ? `<script>(function(h){try{if(location.hash!==h){history.replaceState(history.state,"",location.pathname+location.search+h);var scroll=function(){var id=h.slice(1);try{id=decodeURIComponent(id)}catch(e){}var target=document.getElementById(id);if(!target){var named=document.getElementsByName(id);target=named&&named[0]}if(target&&typeof target.scrollIntoView==="function")target.scrollIntoView()};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",scroll,{once:true});else scroll()}}catch(e){}})(${JSON.stringify(hash)});</script>`
    : "";
  
  const init: { site: string; vpath: string; locationOrigin?: "virtual"; evalShim?: "on"; evalProxy?: "on"; queryRoutes?: "on"; evalShimRenamer?: "on"; evalRewrite?: "on"; evalSentinel?: "on"; perfStack?: "on"; ancPath?: string; rawFrame?: "on" } = {
    site: siteToken(dest),
    vpath: virtualPath,
  };
  
  if (queryRoutesOn) init.queryRoutes = "on";
  if (locationOrigin === "virtual") init.locationOrigin = "virtual";
  
  if (evalShim === "on") init.evalShim = "on";
  
  if (evalProxy === "on") init.evalProxy = "on";

  
  if (evalShimRenamer === "on") init.evalShimRenamer = "on";
  
  if (evalRewrite === "on") init.evalRewrite = "on";
  if (evalSentinel === "on") init.evalSentinel = "on";

  
  if (perfStack === "on") init.perfStack = "on";

  
  if (rawFrame === "on") init.rawFrame = "on";

  
  if ((evalProxy === "on" || evalSentinel === "on") && ancPath.startsWith("/")) {
    try {
      
      const u = new URL(ancPath.slice(0, 4096), "https://zl-anc.invalid");
      init.ancPath = u.pathname + u.search + u.hash;
    } catch {
      
    }
  }
  return (
    `<script>window.__ZL=${JSON.stringify(init)};</script>` +
    fragmentFix +
    `<script>${SPA404_WATCHER}</script>` +
    `<script>${BLOCKED_NOTICE_WATCHER}</script>` +
    `<script>${ANCHOR_DL_WATCHER}</script>` +
    (fpScript ? `<script>${fpScript}</script>` : "")
  );
}


export function initSplicePoint(head: string, eos = false): number | null {
  let i = head.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    while (i < head.length && /\s/.test(head[i])) i++;
    if (head.startsWith("<!--", i)) {
      const end = head.indexOf("-->", i + 4);
      if (end === -1) return eos ? 0 : null;
      i = end + 3;
      continue;
    }
    if (head.startsWith("<?", i)) {
      
      const gt = head.indexOf(">", i + 2);
      if (gt === -1) return eos ? 0 : null;
      i = gt + 1;
      continue;
    }

    if (/^<!doctype/i.test(head.slice(i))) {
      const gt = head.indexOf(">", i);
      if (gt === -1) return eos ? 0 : null;
      return gt + 1;
    }
    
    const m = /^<![a-z]*/i.exec(head.slice(i));
    if (m && "<!doctype".startsWith(m[0].toLowerCase())) return eos ? 0 : null;
    if (i >= head.length) return eos ? 0 : null;
    return 0;
  }
}
