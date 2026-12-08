import { describe, expect, it } from "vitest";
import { csAuthOk, mintCsAuth } from "../serve";



function flush(): void {
  for (let i = 0; i < 600; i++) mintCsAuth("flush-" + i, "e");
}

describe("#517 content-script channel secrets", () => {
  it("binds a secret to its client and extension", () => {
    const s = mintCsAuth("client-1", "ext-a");
    expect(csAuthOk("client-1", "ext-a", s)).toBe(true);
    expect(csAuthOk("client-2", "ext-a", s)).toBe(false);
    expect(csAuthOk("client-1", "ext-b", s)).toBe(false);
    expect(csAuthOk("client-1", "ext-a", "garbage")).toBe(false);
    expect(csAuthOk("client-1", "ext-a", "")).toBe(false);
    expect(csAuthOk(undefined, "ext-a", s)).toBe(false);
  });

  it("the scripting binding accepts any extension for its own client", () => {
    const s = mintCsAuth("client-1", null);
    expect(csAuthOk("client-1", "ext-a", s)).toBe(true);
    expect(csAuthOk("client-1", "ext-b", s)).toBe(true);
    expect(csAuthOk("client-2", "ext-a", s)).toBe(false);
  });

  it("a successful check refreshes the LRU order", () => {
    flush();
    const s1 = mintCsAuth("c1", "e1");
    
    for (let i = 0; i < 511; i++) mintCsAuth("filler-" + i, "e");
    expect(csAuthOk("c1", "e1", s1)).toBe(true);
    
    mintCsAuth("filler-final", "e");
    expect(csAuthOk("c1", "e1", s1)).toBe(true);
  });

  it("the oldest secret is evicted at the cap", () => {
    flush();
    const s = mintCsAuth("victim", "e");
    for (let i = 0; i < 512; i++) mintCsAuth("sweep-" + i, "e");
    expect(csAuthOk("victim", "e", s)).toBe(false);
  });
});
