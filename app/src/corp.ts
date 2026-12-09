import { legacyRouteShaped } from "./codec";
import { coiEnabled } from "./swstate";

export function withCorp(r: Response, pathname = ""): Response {
  if (!r || (r.type !== "default" && r.type !== "cors")) return r;
  try {
    const h = new Headers(r.headers);
    h.set("cross-origin-resource-policy", "cross-origin");
    /* #843: proxied (route-shaped) responses never claim COI. Real
       destinations are not cross-origin isolated, and a top-level
       proxied tab would report crossOriginIsolated true. Engine-owned
       assets keep the stamp. */
    if (coiEnabled() && !legacyRouteShaped(pathname)) {
      h.set("cross-origin-embedder-policy", "credentialless");
      h.set("cross-origin-opener-policy", "same-origin");
    }
    return new Response(r.body, {
      status: r.status,
      statusText: r.statusText,
      headers: h,
    });
  } catch {
    return r;
  }
}
