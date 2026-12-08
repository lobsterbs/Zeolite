/// <reference lib="webworker" />

let active = 0;

let settled = 0;
const byHost = new Map<string, number>();
function streamHost(url?: string): string {
  if (!url) return "";
  try { return new URL(url).host; } catch { return ""; }
}
let heartbeat: ReturnType<typeof setInterval> | null = null;
let heartbeatChannel: MessageChannel | null = null;

function startHeartbeat(): void {
  if (heartbeat !== null) return;
  const ch = new MessageChannel();
  heartbeatChannel = ch;
  
  ch.port1.onmessage = () => undefined;
  const ping = () => {
    try {
      ch.port2.postMessage(0);
    } catch {
      
    }
  };
  ping();
  heartbeat = setInterval(ping, 15_000);
}

/** A rewrite stream started pumping: arm the heartbeat. */
export function streamAlive(url?: string): void {
  active++;
  const host = streamHost(url);
  if (host) byHost.set(host, (byHost.get(host) ?? 0) + 1);
  startHeartbeat();
}


export function streamDone(url?: string): void {
  active = Math.max(0, active - 1);
  settled += 1;
  const host = streamHost(url);
  if (host) {
    const count = byHost.get(host) ?? 0;
    if (count <= 1) byHost.delete(host);
    else byHost.set(host, count - 1);
  }
  if (active === 0 && heartbeat !== null) {
    clearInterval(heartbeat);
    heartbeat = null;
    heartbeatChannel?.port1.close();
    heartbeatChannel?.port2.close();
    heartbeatChannel = null;
  }
}

/** Streams currently pumping (test seam). */
export function activeStreams(host?: string): number {
  return host ? byHost.get(host) ?? 0 : active;
}


export function firstStreamSettled(): boolean {
  return settled > 0;
}


export function heartbeatArmed(): boolean {
  return heartbeat !== null;
}
