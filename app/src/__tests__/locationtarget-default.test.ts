

import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { locationTargetingEnabled } from "../swstate";

it("automatic location targeting defaults on (#456 gate 4)", () => {
  expect(locationTargetingEnabled()).toBe(true);
});
