/// <reference lib="webworker" />

let byHost: Map<string, number> = new Map();

function hostOf(dest: string): string {
  try {
    return new URL(dest).host;
  } catch {
    return "";
  }
}

export function loadEnter(dest: string): void {
  const host = hostOf(dest);
  if (!host) return;
  byHost.set(host, (byHost.get(host) ?? 0) + 1);
}

export function loadLeave(dest: string): void {
  const host = hostOf(dest);
  if (!host) return;
  const next = (byHost.get(host) ?? 1) - 1;
  if (next > 0) byHost.set(host, next);
  else byHost.delete(host);
}

export function loadInflight(host?: string): number {
  if (host) return byHost.get(host) ?? 0;
  let total = 0;
  for (const n of byHost.values()) total += n;
  return total;
}

export function loadResetForTests(): void {
  byHost = new Map();
}
