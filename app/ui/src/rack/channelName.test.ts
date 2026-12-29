import { expect, test } from "vitest";
import { channelNameParts } from "./channelName";

test("the fixed ending starts on a word when there is room for a take or key", () => {
  expect(channelNameParts("Hi Hat 1")).toEqual(["", "", "Hi Hat 1"]);
  expect(channelNameParts("Clouds over the harbour C♯9")).toEqual(["Clouds over the harbour ", "", "C♯9"]);
  expect(channelNameParts("Dusty Hat Closed Take 07")).toEqual(["Dusty Hat Closed ", "Take ", "07"]);
  expect(channelNameParts("Kick Room Take 1")[2]).toBe("1");
  expect(channelNameParts("Reese Bass Long")[2]).toBe("");
  expect(channelNameParts("Kick Drum Break  ")[2]).toBe("");
  expect(channelNameParts("Drum-Take-12  ")[2]).toBe("12");
  expect(channelNameParts("Glass Key.F3")[2]).toBe("F3");
});

test("splitting a name keeps combined characters and directional text intact", () => {
  expect(channelNameParts("Take_Jazz_é_007_F#")).toEqual(["Take_Jazz_", "é_007_", "F#"]);
  expect(channelNameParts("Take_Jazz_e\u0301_007_F#")).toEqual(["Take_Jazz_", "e\u0301_007_", "F#"]);
  expect(channelNameParts("Percussion_e\u0301🥁")[2]).toBe("e\u0301🥁");
  const rtl = "תוף בס עמוק ארוך 01";
  expect(channelNameParts(rtl)).toEqual([rtl, "", ""]);
  for (const name of ["Kick", "Wide   room 03", "Break 🥁 002", "Dry_hats_07_G#"]) {
    expect(channelNameParts(name).join("")).toBe(name);
  }
});
