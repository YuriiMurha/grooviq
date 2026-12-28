import { expect, it } from "vitest";
import { rollTarget } from "./panels";

it("f7_opens_the_roll_for_the_selected_channel", () => {
  expect(rollTarget(3, [1, 3, 5])).toBe(3);
  // Nothing selected, or a channel that is gone: the first channel.
  expect(rollTarget(null, [1, 3, 5])).toBe(1);
  expect(rollTarget(9, [1, 3, 5])).toBe(1);
  expect(rollTarget(null, [])).toBeNull();
});
