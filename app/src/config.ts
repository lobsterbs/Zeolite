

const g = globalThis as typeof globalThis & {
  ZL_WISP_URL?: string;
  location?: Location;
};

/** Wisp server WebSocket endpoint for this deployment. */
export const ZL_WISP_URL: string =
  g.ZL_WISP_URL ??
  ((g.location?.protocol === "https:" ? "wss://" : "ws://") +
    (g.location?.host ?? "localhost:6002") +
    "/wisp/");


let primaryWispOverride: string | null = null;


export function normalizeWispUrl(url: string): string | null {
  if (typeof url !== "string") return null;
  const t = url.trim();
  if (!t.startsWith("ws://") && !t.startsWith("wss://")) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
    return u.href;
  } catch {
    return null;
  }
}

/** The primary wisp endpoint in use right now. */
export function primaryWispUrl(): string {
  return primaryWispOverride ?? ZL_WISP_URL;
}


export function primaryWispOverrideValue(): string | null {
  return primaryWispOverride;
}


export function setPrimaryWispOverride(url: string | null): void {
  primaryWispOverride = url;
}


export function httpsUpgraded(dest: string, enabled: boolean): string {
  return enabled && dest.startsWith("http://")
    ? "https://" + dest.slice("http://".length)
    : dest;
}
