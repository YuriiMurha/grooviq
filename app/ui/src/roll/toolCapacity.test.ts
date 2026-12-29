import { expect, it } from "vitest";
import { visibleTools } from "./toolCapacity";

it("keeps all tools at exact fit and frees room for More one pixel below", () => {
  expect(visibleTools(150, [70, 50, 20], 5, 40)).toBe(3);
  expect(visibleTools(149, [70, 50, 20], 5, 40)).toBe(1);
  expect(visibleTools(115, [70, 50, 20], 5, 40)).toBe(1);
  expect(visibleTools(100, [70, 50, 20], 5, 40)).toBe(0);
  expect(visibleTools(0, [], 4, 32)).toBe(0);
});

it("never hides an earlier group to fit a later one, including at double text size", () => {
  for (const scale of [1, 2]) {
    const groups = [168, 84.5 * scale, 26, 26, 26, 26, 155 * scale, 199 * scale, 54, 26, 26];
    const more = 58 * scale;
    const used = (n: number) => groups.slice(0, n).reduce((sum, w) => sum + w, 0)
      + 4 * Math.max(0, n - 1) + (n === groups.length ? 0 : more + (n ? 4 : 0));
    for (let width = more; width < 1600; width += 7) {
      const count = visibleTools(width, groups, 4, more);
      expect(used(count)).toBeLessThanOrEqual(width);
      if (count < groups.length) expect(used(count + 1)).toBeGreaterThan(width);
    }
  }
});
