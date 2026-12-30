import { expect, it } from "vitest";
import { repeatFailure } from "./areaRecovery";

it("only escalates a repeat within five seconds, even at startup", () => {
  expect(repeatFailure(-Infinity, 20)).toBe(false);
  expect(repeatFailure(0, 5000)).toBe(true);
  expect(repeatFailure(100, 5101)).toBe(false);
});
