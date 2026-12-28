import { describe, expect, test } from "vitest";
import { NOTE_MIN, panelMinimums, type PanelChrome } from "./panelLayout";

const chrome: PanelChrome = { rackHeader: 40, firstRackRow: 28, rackPadding: 16, rollHeader: 40, tools: 105.625, velocity: 72, playlistChrome: 84 };

describe("measured panel layout", () => {
  test.each([105.625, 105.5625, 105.5859375, 106.0625])("preserves note space with fractional tools %s", (tools) => {
    const minimum = panelMinimums({ ...chrome, tools });
    expect(minimum.rack).toBe(84);
    expect(minimum.roll - chrome.rollHeader - tools - chrome.velocity).toBeGreaterThanOrEqual(NOTE_MIN);
    expect(minimum.roll).toBe(Math.ceil(chrome.rollHeader + tools + chrome.velocity + NOTE_MIN));
  });

  test("includes visible velocity and leaves space for an empty rack", () => {
    expect(panelMinimums(chrome)).toEqual({ rack: 84, roll: 330, playlist: 148 });
    expect(panelMinimums({ ...chrome, velocity: 0, firstRackRow: 0 })).toEqual({ rack: 80, roll: 258, playlist: 148 });
    expect(panelMinimums({ ...chrome, rackHeader: 40.1, velocity: 72.5, playlistChrome: 116.1 })).toEqual({ rack: 85, roll: 331, playlist: 181 });
  });

  test.each([NaN, Infinity, -1])("rejects invalid measurements %s", (tools) => {
    expect(() => panelMinimums({ ...chrome, tools })).toThrow(RangeError);
  });
});
