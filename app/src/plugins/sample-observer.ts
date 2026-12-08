

import type { PluginHooks } from "../plugins";
import { DIAG } from "../diag";

let seen = false;

export function register(hooks: PluginHooks): void {
  hooks.onResponse = ({ url, status }) => {
    if (seen) return;
    seen = true;
    DIAG.emit({
      category: "RUNTIME",
      severity: "info",
      message: "sample-observer plugin loaded and saw a response: " + status + " " + url,
    });
  };
}
