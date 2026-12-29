import { expect, it, vi } from "vitest";
import { createDropLayout, hitPlaylistSoundDrop, hitStepGridDrop, previewPlaylistSoundDrop, registerPlaylistDrop, registerStepDrop, revealPlaylistSound } from "./soundDropTargets";

it("keeps an unchanged layout stable, and retires it after a scroll, snap change or remount", () => {
  const layout = createDropLayout();
  const canvas = {};
  const initial = layout(canvas, 0, 960);
  expect(layout(canvas, 0, 960)).toBe(initial);
  const moved = layout(canvas, -12, 960);
  expect(moved).not.toBe(initial);
  expect(layout(canvas, -12, 240)).not.toBe(moved);
  expect(layout(canvas, 0, 960)).not.toBe(initial);
  expect(createDropLayout()(canvas, 0, 960)).not.toBe(initial);
});

it("only the current surface receives hits and only a Playlist hit shows a clip", () => {
  const point = { x: 42, y: 58 };
  const append = { layout: 1, destination: { kind: "append" } } as const;
  const clip = { layout: 2, destination: { kind: "clip", stamp: { generation: 1, revision: 3 }, track: 42, startTick: 960 } } as const;
  const preview = vi.fn();
  const old = registerPlaylistDrop({ generation: () => 1, hit: () => null, preview: vi.fn(), placed: vi.fn() });
  const oldGrid = registerStepDrop(() => null);
  const off = registerPlaylistDrop({ generation: () => 1, hit: () => clip, preview, placed: vi.fn() });
  const offGrid = registerStepDrop(() => append);
  old();
  oldGrid();
  try {
    expect(hitStepGridDrop(point)).toEqual(append);
    expect(hitPlaylistSoundDrop(point)).toEqual(clip);
    preview.mockReturnValueOnce({ trackName: "Room" });
    expect(previewPlaylistSoundDrop(clip, "Bell", 0.125)).toEqual({ trackName: "Room" });
    expect(preview).toHaveBeenLastCalledWith(clip, "Bell", 0.125);
    previewPlaylistSoundDrop(append);
    expect(preview).toHaveBeenLastCalledWith(null, "", undefined);
  } finally { off(); offGrid(); }
  expect(hitStepGridDrop(point)).toBeNull();
  expect(hitPlaylistSoundDrop(point)).toBeNull();
  previewPlaylistSoundDrop(clip);
  expect(preview).toHaveBeenCalledTimes(2);
});

it.each(["refused", "replaced"] as const)("does not reveal a clip after a %s placement", outcome => {
  let generation = 1;
  const placed = vi.fn();
  const off = registerPlaylistDrop({ generation: () => generation, hit: () => null, preview: vi.fn(), placed });
  try {
    const reply = { generation, revision: 3, status: "applied", createdIds: [9, 10] } as const;
    revealPlaylistSound(reply, 7);
    expect(placed).toHaveBeenCalledWith(reply, 10, 7);
    if (outcome === "replaced") generation++;
    revealPlaylistSound({ ...reply, status: outcome === "refused" ? "refused" : "applied" }, 7);
    expect(placed).toHaveBeenCalledTimes(1);
  } finally { off(); }
});
