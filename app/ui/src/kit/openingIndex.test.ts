import { expect, test } from "vitest";
import { openingIndex } from "./openingIndex";

test("directions wrap and jump keys find an entry while opening", () => {
  const entries = [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }];
  expect(openingIndex(entries, 0, "ArrowUp")).toBe(2);
  expect(openingIndex(entries, 2, "ArrowDown")).toBe(0);
  expect(openingIndex(entries, 1, "Home")).toBe(0);
  expect(openingIndex(entries, 1, "End")).toBe(2);
  expect(openingIndex(entries, 0, "b")).toBe(1);
  expect(openingIndex(entries, 1, "x")).toBe(1);
});
