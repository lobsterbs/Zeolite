import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";


vi.mock("../transport", () => ({ currentEngine: () => "libcurl" }));

import { isImageLazy } from "../swstate";

describe("lazy images default (always on)", () => {
  it("the rewrite pass is enabled with no config push", () => {
    expect(isImageLazy()).toBe(true);
  });
});
