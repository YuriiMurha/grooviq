import { describe, expect, it } from "vitest";
import { changePanels, escapeAction, fitEditors, fitWorkspace, INITIAL_WORKSPACE, panelShortcut, workspaceBudget, type WorkspacePanels } from "./workspacePanels";

const key = (state: WorkspacePanels, input: string, selected = 2) =>
  changePanels(state, panelShortcut(input, selected)!);
const notes = key(INITIAL_WORKSPACE, "F7");

describe("workspace actions", () => {
  it("rule 3: Escape resolves the topmost action before the open row or a waiting sample", () => {
    const layers = { dragging: true, menu: true, search: true, browserOverlay: true, previewing: true, waitingSound: true };
    expect(escapeAction(notes, layers)).toEqual({ silencePreview: true, dismiss: "drag" });
    layers.dragging = false;
    expect(escapeAction(notes, layers).dismiss).toBe("menu");
    layers.menu = false;
    expect(escapeAction(notes, layers).dismiss).toBe("search");
    layers.search = false;
    expect(escapeAction(notes, layers)).toEqual({ silencePreview: true, dismiss: "browser" });
    layers.browserOverlay = false;
    expect(escapeAction(notes, layers).dismiss).toBe("row");
    expect(escapeAction(INITIAL_WORKSPACE, layers)).toEqual({ silencePreview: true, dismiss: null });
    layers.previewing = false;
    expect(escapeAction(INITIAL_WORKSPACE, layers)).toEqual({ silencePreview: false, dismiss: "sound" });
    layers.waitingSound = false;
    expect(escapeAction(INITIAL_WORKSPACE, layers).dismiss).toBeNull();
  });

  it("rules 1 and 2: one face follows selection and toggles closed on its own row", () => {
    expect(notes).toEqual(changePanels(INITIAL_WORKSPACE, { type: "face", channel: 2, face: "notes" }));
    const moved = changePanels(notes, { type: "select", channel: 8 });
    expect(moved.open).toEqual({ channel: 8, face: "notes" });
    const sound = { type: "face", channel: 8, face: "sound" } as const;
    expect(changePanels(moved, sound).open?.face).toBe("sound");
    expect(changePanels(changePanels(moved, sound), sound)).toEqual(INITIAL_WORKSPACE);
    expect(changePanels(moved, { type: "select", channel: null })).toEqual(INITIAL_WORKSPACE);
    expect(panelShortcut("F7", null)).toBeNull();
  });

  it("rules 4 and 12: mixer closes the active row and opening a row restores the Playlist", () => {
    const mixer = key(notes, "F9");
    expect(mixer).toMatchObject({ open: null, lower: "mixer", full: false });
    expect(key(mixer, "F9")).toEqual(INITIAL_WORKSPACE);
    expect(key(mixer, "F5")).toEqual(INITIAL_WORKSPACE);
    expect(key(mixer, "F7")).toEqual(notes);
    expect(key(notes, "F6")).toEqual(INITIAL_WORKSPACE);
    expect(key(INITIAL_WORKSPACE, "F6")).toEqual(INITIAL_WORKSPACE);
    expect(key(notes, "F7")).toEqual(INITIAL_WORKSPACE);
  });

  it("rule 14: a synth starts in Notes while a sample returns to steps", () => {
    expect(changePanels(key(notes, "F9"), { type: "add", channel: 2, kind: "synth" })).toEqual(notes);
    expect(changePanels(notes, { type: "add", channel: 3, kind: "sampler" })).toEqual(INITIAL_WORKSPACE);
  });

  it("rule 9: expanding and fitting a small window preserve the chosen height", () => {
    const resized = changePanels(notes, { type: "resize", height: 300 });
    const expand = { type: "expand", channel: 2 } as const;
    const full = changePanels(resized, expand);
    expect(workspaceBudget(full, 1280, 716)).toMatchObject({ collapsed: true, maxRack: 686 });
    expect(changePanels(full, expand)).toEqual(resized);
    expect(workspaceBudget(resized, 900, 488)).toMatchObject({ collapsed: false, maxRack: 426 });
    expect(resized.height).toBe(300);
    expect(changePanels(resized, { type: "resize", height: NaN })).toBe(resized);
  });
});

describe("workspace height", () => {
  it("keeps a full fader in the small window and at least one rack row at higher zoom", () => {
    const mixer = key(notes, "F9");
    const normal = workspaceBudget(mixer, 900, 472);
    expect(fitEditors(normal, 640, null)).toMatchObject({ channels: 192, lower: 280, notes: 0 });
    expect(fitEditors(normal, 114, null).lower).toBe(358);
    expect(fitEditors(workspaceBudget(mixer, 640, 288), 640, null)).toMatchObject({ channels: 80, lower: 208 });
  });

  it("reserves the roll floor and scrolls the editors together only when their minima cannot fit", () => {
    const minimum = { rack: 88, roll: 320 };
    const compact = fitEditors(workspaceBudget(notes, 900, 472), 350, minimum);
    expect(compact).toMatchObject({ rack: 446, channels: 126, notes: 320, lower: 26, collapsed: true });
    const zoom = fitEditors(workspaceBudget(notes, 640, 288), 350, minimum);
    expect(zoom).toMatchObject({ rack: 262, channels: 88, notes: 320, lower: 26 });
  });

  it("folds the Playlist only when the full rack would cost note space on a desktop", () => {
    const minimum = { rack: 84, roll: 298 };
    const normal = workspaceBudget(notes, 1280, 712);
    expect(fitEditors(normal, 342, minimum)).toMatchObject({ notes: 356, lower: 30, collapsed: true });
    expect(fitEditors(normal, 238, minimum)).toMatchObject({ notes: 356, lower: 118, collapsed: false });
    expect(fitEditors(workspaceBudget(notes, 1680, 962), 342, minimum)).toMatchObject({
      notes: 502, lower: 118, collapsed: false,
    });
  });

  it.each([[1280, 716, 246, 118], [900, 488, 170, 62]])(
    "rule 8: at width %i the lower area gets the remaining height and only the rack scrolls",
    (width, height, normal, editing) => {
      const closed = workspaceBudget(INITIAL_WORKSPACE, width, height);
      expect(fitWorkspace(closed, 100)).toEqual({ rack: 100, lower: height - 100, scroll: false });
      expect(fitWorkspace(closed, 10_000)).toMatchObject({ lower: normal, scroll: true });
      const open = workspaceBudget(notes, width, height);
      expect(fitWorkspace(open, open.maxRack)).toMatchObject({ lower: editing, scroll: false });
      expect(fitWorkspace(open, open.maxRack + 1)).toMatchObject({ lower: editing, scroll: true });
    },
  );

  // Rack content at the 240 px editor floor includes the header, padding and open channel.
  it.each([[1280, 716, 30, 680, 690], [900, 488, 26, 455, 465]])(
    "rule 9: at width %i the collapsed Playlist leaves room up to the last fitting strip",
    (width, height, strip, lastFit, firstScroll) => {
      const full = workspaceBudget(changePanels(notes, { type: "expand", channel: 2 }), width, height);
      expect(fitWorkspace(full, lastFit)).toEqual({ rack: height - strip, lower: strip, scroll: false });
      expect(fitWorkspace(full, firstScroll)).toEqual({ rack: height - strip, lower: strip, scroll: true });
    },
  );

  it("rule 8: at 200% zoom the Playlist title brings back the lower area", () => {
    const budget = workspaceBudget(notes, 640, 288);
    expect(budget.collapsed).toBe(true);
    expect(fitWorkspace(budget, 344)).toEqual({ lower: 26, rack: 262, scroll: true });
    const restored = changePanels(notes, panelShortcut("F5", 2, budget.collapsed)!);
    expect(fitWorkspace(workspaceBudget(restored, 640, 288), 344).lower).toBe(170);
  });
});
