import { describe, expect, test } from "vitest";
import { openRowMinimum } from "../rack/rackLayout";
import { editorFrame, playlistMinimum } from "./panelLayout";

describe("measured panel layout", () => {
  test.each([83.625, 105.5625, 105.5859375, 116.0625])("preserves a whole track below fractional controls %s", chrome => {
    const minimum = playlistMinimum(chrome);
    expect(minimum - chrome).toBeGreaterThanOrEqual(64);
    expect(minimum - chrome).toBeLessThan(65);
  });

  test.each([false, true])("reserves 112 note pixels even with velocity and resizing (compact %s)", compact => {
    const { editor, plate } = openRowMinimum(compact);
    const frame = editorFrame(compact);
    expect(editor - frame.velocity - frame.grip).toBeGreaterThanOrEqual(112);
    expect(frame.minimum).toBe(plate + editor + frame.title + 2 * frame.inset);
  });

  test.each([NaN, Infinity, -1])("rejects invalid measurements %s", chrome => {
    expect(() => playlistMinimum(chrome)).toThrow(RangeError);
  });
});
