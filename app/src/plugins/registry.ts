

import type { PluginHooks } from "../plugins";
import { register as sampleObserver } from "./sample-observer";

export type PluginRegister = (hooks: PluginHooks) => void;

export const REGISTRY: Record<string, PluginRegister> = {
  "sample-observer": sampleObserver,
};
