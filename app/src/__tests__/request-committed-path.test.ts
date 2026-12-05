import { describe, expect, it } from "vitest";

import { encodeDest, setRouteKey } from "../codec";
import { virtualizeCommittedPathInSearch } from "../request";

/* #714 suspect B: batchexecute source-path carried the committed
   engine route path (/j/<token>) instead of the virtual path, and the
   identifier RPC was silently refused. */
describe("virtualizeCommittedPathInSearch (#714)", () => {
  setRouteKey(null);

  const committed = encodeDest("https://accounts.google.com/v3/signin/identifier");
  const initiator = `http://127.0.0.1:8080${committed}`;

  it("rewrites a query param equal to the committed route path to the virtual path", () => {
    const virtual = "https://accounts.google.com/v3/signin/identifier?continue=https://accounts.google.com/";
    const dest = `http://127.0.0.1:8080/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e&source-path=${encodeURIComponent(committed)}`;
    const out = virtualizeCommittedPathInSearch(dest, initiator, virtual);
    expect(out).toContain("source-path=%2Fv3%2Fsignin%2Fidentifier");
    expect(out).not.toContain(encodeURIComponent(committed));
  });

  it("leaves unrelated params and non-route initiators untouched (fail-closed)", () => {
    const virtual = "https://accounts.google.com/v3/signin/identifier";
    const dest = `http://127.0.0.1:8080/x?source-path=${encodeURIComponent(committed)}&hl=en`;
    expect(virtualizeCommittedPathInSearch(dest, "https://example.com/plain", virtual)).toBe(dest);
    expect(virtualizeCommittedPathInSearch(dest, undefined, virtual)).toBe(dest);
    expect(virtualizeCommittedPathInSearch(dest, initiator, virtual)).toContain("hl=en");
  });
});
