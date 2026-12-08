

import { applyCosmeticPage } from "./cosmetic-page";

const G = globalThis as unknown as Record<string, unknown>;
if (typeof G.__zlCosmeticRun !== "function") {
  const run = (payload: unknown): void => {
    applyCosmeticPage(G, payload);
  };
  
  try {
    Object.defineProperty(G, "__zlCosmeticRun", { value: run, writable: true, configurable: true, enumerable: false });
  } catch {
    G.__zlCosmeticRun = run;
  }
}
