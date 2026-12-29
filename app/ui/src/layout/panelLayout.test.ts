import { describe, expect, test } from "vitest";
import { openRowMinimum } from "../rack/rackLayout";
import { editorFrame, fitTransport, playlistMinimum } from "./panelLayout";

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
    expect(fitTransport(885, 472, 148, 56, 56)).toEqual({ short: false, height: 472 });
    expect(fitTransport(900, 495, 148, 56, 56)).toEqual({ short: false, height: 495 });
    expect(fitTransport(900, 494, 148, 56, 56)).toEqual({ short: true, height: 518 });
    expect(fitTransport(900, 518, 148, 32, 56)).toEqual({ short: true, height: 518 });
    expect(fitTransport(900, 519, 148, 32, 56)).toEqual({ short: false, height: 495 });
    expect(fitTransport(960, 495, 149, 56, 56).short).toBe(true);
    expect(fitTransport(961, 472, 148, 56, 56).short).toBe(false);
    expect(fitTransport(1280, 472, 148, 56, 56).short).toBe(false);
    expect(fitTransport(640, 288, 180, 80, 56)).toEqual({ short: false, height: 288 });
    expect(fitTransport(900, 472, 148, 56, NaN)).toEqual({ short: false, height: 472 });
  });
});
