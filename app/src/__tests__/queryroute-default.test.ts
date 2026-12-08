import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";


vi.mock("../transport", () => ({ currentEngine: () => "libcurl" }));

import { queryRoutesEnabled } from "../swstate";

describe("injector default (always on)", () => {
  it("query-shape routes are enabled with no config push", () => {
    expect(queryRoutesEnabled()).toBe(true);
  });
});
