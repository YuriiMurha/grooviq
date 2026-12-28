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
    expect(mixer).toMatchObject({ open: null, lower: "mixer" });
    expect(key(mixer, "F9")).toEqual(INITIAL_WORKSPACE);
    expect(key(mixer, "F5")).toEqual(INITIAL_WORKSPACE);
    expect(key(mixer, "F7")).toEqual(notes);
    expect(key(notes, "F6")).toEqual(INITIAL_WORKSPACE);
    expect(key(INITIAL_WORKSPACE, "F6")).toEqual(INITIAL_WORKSPACE);
    expect(key(notes, "F7")).toEqual(INITIAL_WORKSPACE);
  });

  it("F5 keeps an open editor when the Playlist fits and closes it when folded", () => {
    expect(changePanels(notes, panelShortcut("F5", 2, false)!)).toEqual(notes);
    expect(changePanels(notes, panelShortcut("F5", 2, true)!)).toEqual(INITIAL_WORKSPACE);
  });
});

describe("workspace height", () => {
  it("uses the same compact breakpoint as the rack, including the last compact pixel", () => {
    expect(workspaceBudget(INITIAL_WORKSPACE, 960, 600)).toMatchObject({ compact: true, maxRack: 430 });
    expect(workspaceBudget(INITIAL_WORKSPACE, 961, 600)).toMatchObject({ compact: false, maxRack: 354 });
  });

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

  it("gives a busy mixer full travel as soon as the workspace has 600 px", () => {
    const mixer = key(notes, "F9");
    expect(fitEditors(workspaceBudget(mixer, 1280, 599), 2_500, null).lower).toBe(280);
    expect(fitEditors(workspaceBudget(mixer, 1280, 600), 2_500, null).lower).toBe(348);
    expect(fitEditors(workspaceBudget(mixer, 900, 712), 2_500, null).lower).toBe(348);
  });

  it("rule 8: at 200% zoom the Playlist title brings back the lower area", () => {
    const budget = workspaceBudget(notes, 640, 288);
    expect(budget.collapsed).toBe(true);
    expect(workspaceBudget(notes, 641, 288).collapsed).toBe(false);
    expect(workspaceBudget(INITIAL_WORKSPACE, 640, 288).collapsed).toBe(false);
    expect(fitWorkspace(budget, 344)).toEqual({ lower: 26, rack: 262, scroll: true });
    const restored = changePanels(notes, panelShortcut("F5", 2, budget.collapsed)!);
    expect(fitWorkspace(workspaceBudget(restored, 640, 288), 344).lower).toBe(170);
  });
});
