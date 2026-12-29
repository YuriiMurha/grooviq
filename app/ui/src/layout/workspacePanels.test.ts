import { describe, expect, it } from "vitest";
import { changePanels, escapeAction, fitWorkspace, INITIAL_WORKSPACE, panelShortcut, workspaceBudget, type WorkspacePanels } from "./workspacePanels";

const key = (state: WorkspacePanels, input: string, selected = 2) =>
  changePanels(state, panelShortcut(input, selected)!);
const notes = key(INITIAL_WORKSPACE, "F7");

describe("workspace actions", () => {
  it("a strip request closes Notes and replaces the previous target without toggling the mixer", () => {
    const target = { generation: 1, channel: 4, track: 81 };
    const routed = changePanels(notes, { type: "mixer", target });
    expect(routed).toMatchObject({ lower: "mixer", open: null, full: false, mixerTarget: target });
    const direct = changePanels(routed, { type: "mixer", target: { generation: 1, channel: 7 } });
    expect(direct.lower).toBe("mixer");
    expect(direct.mixerTarget?.track).toBeUndefined();
    const closed = key(direct, "F9");
    expect(closed.lower).toBe("playlist");
    expect(key(closed, "F9").mixerTarget).toBeUndefined();
  });

  it("rule 3: Escape dismisses a drag or a menu before the open row", () => {
    const layers = { dragging: true, menu: true };
    expect(escapeAction(notes, layers)).toBe("drag");
    layers.dragging = false;
    expect(escapeAction(notes, layers)).toBe("menu");
    layers.menu = false;
    expect(escapeAction(notes, layers)).toBe("row");
    expect(escapeAction(INITIAL_WORKSPACE, layers)).toBeNull();
  });

  it("rules 1 and 2: notes follow selection and toggle closed on their own row", () => {
    expect(notes).toEqual(changePanels(INITIAL_WORKSPACE, { type: "notes", channel: 2 }));
    const moved = changePanels(notes, { type: "select", channel: 8 });
    expect(moved.open).toEqual({ channel: 8 });
    expect(key(moved, "F7", 8)).toEqual(INITIAL_WORKSPACE);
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
    expect(fitWorkspace(normal, 640)).toMatchObject({ rack: 192, lower: 280 });
    expect(fitWorkspace(normal, 114).lower).toBe(358);
    expect(fitWorkspace(workspaceBudget(mixer, 640, 288), 640)).toMatchObject({ rack: 80, lower: 208 });
  });

  it("keeps the minimum note editor and a full lane until they miss by one pixel", () => {
    expect(workspaceBudget(notes, 1280, 453, 148)).toMatchObject({ maxRack: 305, collapsed: false });
    expect(workspaceBudget(notes, 1280, 452, 148)).toMatchObject({ maxRack: 422, collapsed: true });
    expect(workspaceBudget(notes, 960, 962, 180)).toMatchObject({ maxRack: 782, collapsed: false });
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
    expect(fitWorkspace(workspaceBudget(mixer, 1280, 599), 2_500).lower).toBe(280);
    expect(fitWorkspace(workspaceBudget(mixer, 1280, 600), 2_500).lower).toBe(348);
    expect(fitWorkspace(workspaceBudget(mixer, 900, 712), 2_500).lower).toBe(348);
  });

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
    const budget = workspaceBudget(notes, 640, 288, 180);
    expect(budget.collapsed).toBe(true);
    expect(workspaceBudget(notes, 640, 888, 180).collapsed).toBe(false);
    expect(workspaceBudget(INITIAL_WORKSPACE, 640, 288).collapsed).toBe(false);
    expect(fitWorkspace(budget, 344)).toEqual({ lower: 26, rack: 262, scroll: true });
    const restored = changePanels(notes, panelShortcut("F5", 2, budget.collapsed)!);
    expect(fitWorkspace(workspaceBudget(restored, 640, 288), 344).lower).toBe(170);
  });
});
