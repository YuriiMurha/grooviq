import { expect, it } from "vitest";
import { SYNTH_PRESETS } from "../api/notes";
import { adjacentPreset } from "./presetStep";

it("steps through every factory preset and back across both ends", () => {
  for (const [i, preset] of SYNTH_PRESETS.entries()) {
    const next = adjacentPreset(preset, 1);
    expect(next).toBe(SYNTH_PRESETS[(i + 1) % SYNTH_PRESETS.length]);
    expect(adjacentPreset(next, -1)).toBe(preset);
  }
});

it.each([null, "User sound"])("starts at the appropriate end for %s", preset => {
  expect(adjacentPreset(preset, 1)).toBe(SYNTH_PRESETS[0]);
  expect(adjacentPreset(preset, -1)).toBe(SYNTH_PRESETS.at(-1));
});
