import { expect, test } from "vitest";
import { channelNameParts } from "./channelName";

test("the fixed ending starts on a word when there is room for a take or key", () => {
  expect(channelNameParts("Clouds over the harbour C♯9")).toEqual(["Clouds over the harbour ", "C♯9"]);
  expect(channelNameParts("Dusty Hat Closed Take 07")).toEqual(["Dusty Hat Closed ", "Take 07"]);
});

test("splitting a name keeps combined characters and directional text intact", () => {
  expect(channelNameParts("Take_Jazz_e\u0301_007_F#")).toEqual(["Take_Jazz_", "e\u0301_007_F#"]);
  const rtl = "תוף בס עמוק ארוך 01";
  expect(channelNameParts(rtl)).toEqual([rtl, ""]);
  for (const name of ["Kick", "Wide   room 03", "Break 🥁 002", "Dry_hats_07_G#"]) {
    expect(channelNameParts(name).join("")).toBe(name);
  }
});
