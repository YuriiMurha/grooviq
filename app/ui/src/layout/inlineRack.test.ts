import { describe, expect, it } from "vitest";
import { fitRowEditor, revealRow } from "./inlineRack";
import { fitTransport } from "./panelLayout";
import { changePanels, INITIAL_WORKSPACE, workspaceBudget } from "./workspacePanels";

const ids = (count: number) => Array.from({ length: count }, (_, i) => 100 + 2 * i);
const notes = changePanels(INITIAL_WORKSPACE, { type: "notes", channel: 100 });
const full = changePanels(notes, { type: "expand", channel: 100 });
const fit = (width: number, height: number, count: number, panels = notes) =>
  fitRowEditor(panels, workspaceBudget(panels, width, height), ids(count))!;

describe("notes inside a channel", () => {
  for (const [width, height] of [[1280, 712], [900, 496]]) {
    it.each([1, 4, 6, 7, 8, 9, 12])(`keeps the grip under the pointer across every density at ${width} px with %i channels`, count => {
      const channels = ids(count);
      for (const row of new Set([0, Math.floor(count / 2), count - 1])) {
        const selected = changePanels(notes, { type: "select", channel: channels[row] });
        const budget = workspaceBudget(selected, width, height, 148);
        const start = fitRowEditor(selected, budget, channels)!;
        const { edge, heightAt } = start.range!;
        let lastRack = 0;
        for (let pointer = edge.min; pointer <= edge.max; pointer++) {
          const height = heightAt(pointer);
          const fit = fitRowEditor(selected, budget, channels, 0, height)!;
          const open = fit.vertical.open!;
          expect(open.top + open.height).toBe(pointer);
          expect(open.height).toBe(height);
          expect(fit.rack).toBeGreaterThanOrEqual(lastRack);
          expect(fit.lower).toBeGreaterThanOrEqual(148);
          const released = fitRowEditor(changePanels(selected, { type: "resize", height }), budget, channels)!;
          expect(released.vertical.open).toEqual(open);
          expect(fit.rack).toBe(released.rack);
          lastRack = fit.rack;
        }
        expect(heightAt(edge.min - 100)).toBe(start.range!.min);
        expect(heightAt(edge.max + 100)).toBe(start.range!.max);
      }
    });
  }

  it("starts a drag at the actual saved edge even if the new window needs smaller rows", () => {
    const channels = ids(7);
    const last = changePanels(notes, { type: "select", channel: channels[6] });
    const budget = workspaceBudget(last, 1280, 716, 118);
    for (const height of [228, 283]) {
      const saved = changePanels(last, { type: "resize", height });
      const start = fitRowEditor(saved, budget, channels)!;
      const { top } = start.vertical.open!;
      for (let y = top + height; y <= start.range!.edge.max; y++) {
        const drag = start.range!.heightAt(y);
        const open = fitRowEditor(saved, budget, channels, 0, drag)!.vertical.open!;
        expect(open.top + open.height).toBe(y);
      }
    }
  });

  it("reserves a classic step scrollbar without cutting off the last row or Add", () => {
    const budget = workspaceBudget(notes, 1280, 712, 148);
    for (const count of [1, 7, 9, 12]) {
      const fit = fitRowEditor(notes, budget, ids(count), 17)!;
      expect(fit.scroll).toBe(false);
      expect(fit.title + 2 * fit.inset + fit.vertical.height + fit.footer + 17).toBe(fit.rack);
      expect(fit.lower).toBeGreaterThanOrEqual(148);
    }
  });

  it("fits the measured seven-row project at 900 × 560 while retaining a whole track", () => {
    const playlist = 83 + 64 + 1;
    const area = 560 - 56 - 32;
    const before = workspaceBudget(notes, 900, area, playlist);
    expect(fitRowEditor(notes, before, ids(7))!.scroll).toBe(true);
    const first = fitTransport(900, area, playlist, 56, 56);
    const after = workspaceBudget(notes, 900, first.height, playlist);
    for (const gridBar of [0, 15, 17]) {
      const current = fitRowEditor(notes, after, ids(7), gridBar)!;
      expect(current).toMatchObject({
        lower: 148, scroll: false, rowSize: "thin", vertical: { open: { height: 171 - gridBar } },
        range: { min: 170 - gridBar, max: 171 - gridBar },
      });
      const height = current.range!.heightAt(current.range!.edge.min);
      const smaller = fitRowEditor(changePanels(notes, { type: "resize", height }), after, ids(7), gridBar)!;
      expect(smaller.vertical.open!.height).toBe(170 - gridBar);
      expect(smaller.scroll).toBe(false);
    }
    expect(first).toEqual({ short: true, height: 496 });
    expect(fitTransport(900, area + 24, playlist, 32, 56)).toEqual(first);
  });

  it.each([
    [1280, 716, 1, "full", 330], [1280, 716, 7, "full", 227], [1280, 716, 9, "slim", 220],
    [900, 488, 1, "slim", 250], [900, 488, 7, "slim", 181], [900, 488, 9, "thin", 215],
  ] as const)("fits a %i px window, %i px workspace and %i channels without scrolling", (width, height, count, size, editor) => {
    const result = fit(width, height, count);
    expect(result.rowSize).toBe(size);
    expect(result.vertical.open?.height).toBe(editor);
    expect(result.scroll).toBe(false);
    expect(result.lower).toBeGreaterThanOrEqual(width === 900 ? 62 : 118);
    expect(result.rack + result.lower).toBe(height);
  });

  it("uses channel identity across selection, reordering and removal", () => {
    const moved = changePanels(notes, { type: "select", channel: 104 });
    const budget = workspaceBudget(moved, 900, 488);
    const before = fitRowEditor(moved, budget, ids(7))!;
    expect(before.vertical.open).toEqual({ row: 2, top: 77, height: 181 });
    expect(before.vertical.rows[3].top).toBe(258);
    expect(fitRowEditor(moved, budget, ids(7).reverse())?.vertical.open?.row).toBe(4);
    expect(fitRowEditor(moved, budget, ids(2))).toBeNull();
    expect(fitRowEditor(INITIAL_WORKSPACE, budget, ids(7))).toBeNull();
  });

  it("clamps the remembered height to this window without losing the choice", () => {
    const taller = changePanels(notes, { type: "resize", height: 302 });
    expect(fit(900, 488, 7, taller)).toMatchObject({
      rowSize: "thin", footer: 0, range: { min: 170, max: 249 }, vertical: { open: { height: 249 } },
    });
    expect(fit(1280, 716, 7, taller).vertical.open?.height).toBe(302);
    expect(fit(1280, 716, 7, changePanels(taller, { type: "expand", channel: 100 })).range).toBeNull();
  });

  it.each([[900, 488, 16, 26], [1280, 716, 37, 30]] as const)(
    "maximized at %i px, retains every hit until the 240 px editor needs scrolling", (width, height, count, strip) => {
      expect(fit(width, height, count - 1, full)).toMatchObject({ scroll: false, lower: strip, rowSize: "hair" });
      expect(fit(width, height, count, full)).toMatchObject({ scroll: true, lower: strip, vertical: { open: { height: 240 } } });
    });

  it.each([[640, 288, 26], [900, 488, 62], [1280, 716, 118]] as const)(
    "reveals the last of 24 channels and its editor by the shortest scroll at %i px", (width, height, lower) => {
      const last = fit(width, height, 24, changePanels(notes, { type: "select", channel: 146 }));
      expect(last).toMatchObject({ lower, scroll: true });
      const viewport = last.rack - last.title;
      const offset = revealRow(last.vertical, 0, viewport, last.inset);
      expect(offset).toBeGreaterThan(0);
      expect(last.vertical.height + last.inset - offset).toBe(viewport);
      expect(revealRow(last.vertical, offset, viewport, last.inset)).toBe(offset);
      const first = fit(width, height, 24);
      expect(revealRow(first.vertical, offset, viewport, first.inset)).toBe(first.inset);
    });

  it("keeps the name visible if a zoomed window cannot fit even one normal editor", () => {
    const last = fit(640, 220, 7, changePanels(notes, { type: "select", channel: 112 }));
    expect(revealRow(last.vertical, 0, last.rack - last.title, last.inset)).toBe(last.vertical.rows[6].top + last.inset);
    expect(fit(640, 220, 7, full).vertical.open?.height).toBe(119);
  });

  it("uses the measured Playlist controls and one full lane until they would hide the editor", () => {
    const compact = workspaceBudget(notes, 960, 962, 180);
    expect(compact).toMatchObject({ collapsed: false, maxRack: 782 });
    expect(fitRowEditor(notes, compact, ids(7))!.lower).toBeGreaterThanOrEqual(180);
    expect(workspaceBudget(notes, 900, 425, 180).collapsed).toBe(false);
    expect(workspaceBudget(notes, 900, 424, 180).collapsed).toBe(true);
    expect(() => workspaceBudget(notes, 1280, 716, NaN)).toThrow(RangeError);
  });
});
