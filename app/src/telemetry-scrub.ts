


const ROUTE_MARKERS = ["/__zl_prel__/", "/__zl_navh__/", "/__zl_nav__/"];


export function isTelemetryBeaconUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.host === "play.google.com" && (u.pathname === "/log" || u.pathname.endsWith("/log"))) return true;
  if (u.pathname === "/jserror" || u.pathname.endsWith("/jserror")) return true;
  if (u.pathname === "/gen_204" || u.pathname.endsWith("/gen_204")) {
    for (const [k, v] of u.searchParams) {
      if (k === "err" && v !== "") return true;
    }
  }
  return false;
}


function stripRouteMarkers(s: string): string {
  let out = s;
  for (const m of ROUTE_MARKERS) {
    const esc = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    
    out = out.replace(new RegExp(esc + "[^/?&#\\s\"']*", "g"), "");
    out = out.replace(new RegExp(esc.slice(0, -1) + "(?=[/?#&\\s\"']|$)", "g"), "");
  }
  return out;
}


function stripZlNavhFromSearch(search: string): string {
  if (!search.startsWith("?")) return search;
  const parts = search
    .slice(1)
    .split("&")
    .filter((p) => p !== "" && !p.startsWith("zlNavh="));
  return parts.length > 0 ? "?" + parts.join("&") : "";
}


function replaceEngineOrigin(s: string, engineOrigin: string, virtualOrigin: string | null): string {
  let out = s;
  const enc = encodeURIComponent(engineOrigin);
  const rep = virtualOrigin ?? "";
  if (out.includes(engineOrigin)) out = out.split(engineOrigin).join(rep);
  const encRep = virtualOrigin ? encodeURIComponent(virtualOrigin) : "";
  if (enc !== engineOrigin && out.includes(enc)) out = out.split(enc).join(encRep);
  return out;
}


export function scrubTelemetryUrl(target: string, engineOrigin: string, virtualOrigin: string | null): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  const path = stripRouteMarkers(u.pathname);
  const search0 = stripZlNavhFromSearch(u.search);
  
  const search = search0 ? stripZlNavhFromSearch(replaceEngineOrigin(search0, engineOrigin, virtualOrigin)) : search0;
  const pathOut = replaceEngineOrigin(path, engineOrigin, virtualOrigin);
  /* byte-identical passthrough when nothing engine-minted is present */
  if (pathOut === u.pathname && search === u.search) return target;
  return u.origin + pathOut + search + u.hash;
}


export function scrubTelemetryBody(body: string, engineOrigin: string, virtualOrigin: string | null): string {
  let out = stripRouteMarkers(body);
  out = replaceEngineOrigin(out, engineOrigin, virtualOrigin);
  
  out = out.replace(/(zlNavh["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/g, "$1");
  return out;
}
