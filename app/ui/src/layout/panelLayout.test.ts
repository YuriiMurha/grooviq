import { describe, expect, test } from "vitest";
import { openRowMinimum } from "../rack/rackLayout";
import { editorFrame, playlistMinimum, shortTransport } from "./panelLayout";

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

  test("shortens the transport only below the seven-row threshold without oscillating", () => {
    expect(shortTransport(900, 495, 148, 56, 56)).toBe(false);
    expect(shortTransport(900, 494, 148, 56, 56)).toBe(true);
    expect(shortTransport(900, 518, 148, 32, 56)).toBe(true);
    expect(shortTransport(900, 519, 148, 32, 56)).toBe(false);
    expect(shortTransport(960, 495, 149, 56, 56)).toBe(true);
    expect(shortTransport(961, 472, 148, 56, 56)).toBe(false);
    expect(shortTransport(1280, 472, 148, 56, 56)).toBe(false);
    expect(shortTransport(640, 288, 180, 80, 56)).toBe(false);
  });
});
