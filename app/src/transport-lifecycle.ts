

import { DIAG } from "./diag";

export type TransportState = "idle" | "connecting" | "connected" | "dead";

type Listener = (state: TransportState) => void;

const listeners = new Set<Listener>();
let state: TransportState = "idle";


export function transportState(): TransportState {
  return state;
}

/** Subscribe to state transitions. Returns an unsubscribe function. */
export function onTransportState(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}


export function setTransportState(next: TransportState, reason: string): void {
  if (next === state) return;
  const prev = state;
  state = next;
  DIAG.emit({
    category: "TRANSPORT",
    severity: next === "dead" ? "warning" : "info",
    message: "transport lifecycle: " + prev + " -> " + next + " (" + reason + ")",
  });
  for (const cb of listeners) {
    try {
      cb(next);
    } catch {
      /* listener errors are the listener's problem */
    }
  }
}


export function waitForTransportState(target: TransportState, timeoutMs: number): Promise<boolean> {
  if (state === target) return Promise.resolve(true);
  return new Promise((resolve) => {
    const off = onTransportState((s) => {
      if (s === target) {
        clearTimeout(t);
        off();
        resolve(true);
      }
    });
    const t = setTimeout(() => {
      off();
      resolve(false);
    }, timeoutMs);
  });
}
