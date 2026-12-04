/* #720: Google's unified client-side logging (play.google.com/log) and
   the page error reporters (jserror, gen_204?err= - the #580 shapes)
   carry page-environment facts the sign-in risk engine can correlate
   with the identifier RPC (MI613e). A beacon payload that still names
   the engine origin or carries an engine-minted token (a zlNavh param,
   a __zl route marker) is a correlation tell. The scrub runs at the
   fetch seam on the narrow telemetry classes only: the engine origin is
   rewritten to the page's virtual origin (the value the page itself
   sees; stripped entirely when no virtual origin is known) and engine
   tokens/markers are removed. Pure string surgery - a payload with
   nothing to scrub passes through byte-identical. */

/** The engine-owned route markers a page-copied URL or payload can
    carry. The tail after the marker is the encoded input / token and
    runs to the next separator (encoded tails contain no literal "/"). */
const ROUTE_MARKERS = ["/__zl_prel__/", "/__zl_navh__/", "/__zl_nav__/"];

/** #720: the telemetry beacon classes - play.google.com's unified
    client log plus the #580 error-beacon shapes (jserror,
    gen_204?err=). Deliberately narrow: everything else is untouched. */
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

/** Strip engine route-marker segments ("/__zl_prel__/<token>" and the
    bare marker forms) from a path- or body-embedded string. */
function stripRouteMarkers(s: string): string {
  let out = s;
  for (const m of ROUTE_MARKERS) {
    const esc = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    /* marker plus its token tail (no literal "/" inside an encoded
       tail), then a bare trailing marker */
    out = out.replace(new RegExp(esc + "[^/?&#\\s\"']*", "g"), "");
    out = out.replace(new RegExp(esc.slice(0, -1) + "(?=[/?#&\\s\"']|$)", "g"), "");
  }
  return out;
}

/** Strip every zlNavh=<token> parameter from a raw query string,
    keeping the remaining params byte-identical. zlNavh is engine
    vocabulary on every host; a beacon never legitimately carries one
    as site data. */
function stripZlNavhFromSearch(search: string): string {
  if (!search.startsWith("?")) return search;
  const parts = search
    .slice(1)
    .split("&")
    .filter((p) => p !== "" && !p.startsWith("zlNavh="));
  return parts.length > 0 ? "?" + parts.join("&") : "";
}

/** Replace the engine origin (plain and percent-encoded forms) with
    the virtual origin, or remove it when no virtual origin is known. */
function replaceEngineOrigin(s: string, engineOrigin: string, virtualOrigin: string | null): string {
  let out = s;
  const enc = encodeURIComponent(engineOrigin);
  const rep = virtualOrigin ?? "";
  if (out.includes(engineOrigin)) out = out.split(engineOrigin).join(rep);
  const encRep = virtualOrigin ? encodeURIComponent(virtualOrigin) : "";
  if (enc !== engineOrigin && out.includes(enc)) out = out.split(enc).join(encRep);
  return out;
}

/** #720: scrub a telemetry beacon URL. The path keeps its shape minus
    any engine route markers, the search loses every zlNavh token, and
    any engine-origin occurrence (e.g. a script= or url= parameter) is
    rewritten to the page's virtual origin. Returns the input unchanged
    when nothing engine-minted is present. */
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
  /* scrub the remaining query values (script=, url=, err=, ...) */
  const search = search0 ? stripZlNavhFromSearch(replaceEngineOrigin(search0, engineOrigin, virtualOrigin)) : search0;
  const pathOut = replaceEngineOrigin(path, engineOrigin, virtualOrigin);
  /* byte-identical passthrough when nothing engine-minted is present */
  if (pathOut === u.pathname && search === u.search) return target;
  return u.origin + pathOut + search + u.hash;
}

/** #720: scrub a telemetry beacon POST body (urlencoded, JSON, or
    text). Same rules as the URL scrub plus bare zlNavh token values in
    any key position. Bodies of other content types pass through
    unchanged at the call seam. */
export function scrubTelemetryBody(body: string, engineOrigin: string, virtualOrigin: string | null): string {
  let out = stripRouteMarkers(body);
  out = replaceEngineOrigin(out, engineOrigin, virtualOrigin);
  /* zlNavh=<token> in any position (query pair, JSON "zlNavh":"...",
     form field): the token value is engine-minted, never site data */
  out = out.replace(/(zlNavh["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/g, "$1");
  return out;
}
