

import { applyDomInspect } from "./dominspect-core";

const G = window as unknown as Record<string, unknown>;
if (typeof G.__zlDomInspect !== "function") applyDomInspect(G);
