import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { b64uEncode, decodePath, encodeDest, setRouteKey, setRouteKeys } from "../codec";
import { loadRouteHistory, saveRouteKey } from "../routekey";

/* #828: saveRouteKey does the history read and both writes in one
   readwrite transaction, so overlapping saves (boot mint + rotation)
   cannot interleave and drop a key; routes minted under every surviving
   key stay decodable. */

const key = (n: number) => new Uint8Array(16).map((_, i) => (i * 7 + n) % 256);

afterEach(() => setRouteKey(null));

describe("#828 concurrent saveRouteKey keeps every key in the history", () => {
  it("overlapping saves all survive and decode accepts routes minted under each", async () => {
    const keys = [key(1), key(2), key(3), key(4), key(5)];
    await Promise.all(keys.map((k) => saveRouteKey(k)));
    const hist = await loadRouteHistory();
    expect(hist).not.toBeNull();
    for (const k of keys) {
      expect(hist!.some((h) => b64uEncode(h) === b64uEncode(k))).toBe(true);
    }
    /* Mint one route under each key, then decode all of them against the
       merged history (newest first). */
    const urls: string[] = [];
    const routes: string[] = [];
    for (const k of keys) {
      setRouteKeys([b64uEncode(k)]);
      const u = "https://site.example/p/" + b64uEncode(k).slice(0, 8);
      urls.push(u);
      routes.push(encodeDest(u));
    }
    setRouteKeys(hist!.map((h) => b64uEncode(h)));
    for (let i = 0; i < routes.length; i++) expect(decodePath(routes[i])).toBe(urls[i]);
  });
});
