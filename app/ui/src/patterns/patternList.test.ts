import { expect, it } from "vitest";
import { patternRow } from "./patternList";

it("moves by position and stays within the list after its size changes", () => {
  expect(patternRow("ArrowUp", 3, -1)).toBe(2);
  expect(patternRow("ArrowDown", 3, -1)).toBe(0);
  expect(patternRow("ArrowUp", 3, 0)).toBe(0);
  expect(patternRow("ArrowDown", 3, 0)).toBe(1);
  expect(patternRow("ArrowUp", 3, 2)).toBe(1);
  expect(patternRow("ArrowDown", 3, 2)).toBe(2);
  expect(patternRow("End", 1, 0)).toBe(0);
  expect(patternRow("Home", 3, 2)).toBe(0);
  expect(patternRow("End", 0, -1)).toBeNull();
  expect(patternRow("Escape", 3, 1)).toBeNull();
});
