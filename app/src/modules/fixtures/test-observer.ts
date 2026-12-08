
import type { PluginHooks } from "../../plugins";

export const seen: { urls: string[]; statuses: number[] } = { urls: [], statuses: [] };

export function register(hooks: PluginHooks): void {
  hooks.onRequest = ({ url, headers }) => {
    seen.urls.push(url);
    void headers;
    return { headers: { "x-mod-observer": "one" } };
  };
  hooks.onResponse = ({ status }) => {
    seen.statuses.push(status);
  };
}
