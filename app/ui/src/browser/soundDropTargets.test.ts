import { expect, it, vi } from "vitest";
import { createDropLayout, hitPlaylistSoundDrop, hitStepGridDrop, previewPlaylistSoundDrop, registerPlaylistDrop, registerStepDrop } from "./soundDropTargets";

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
  const old = registerPlaylistDrop({ hit: () => null, preview: vi.fn() });
  const oldGrid = registerStepDrop(() => null);
  const off = registerPlaylistDrop({ hit: () => clip, preview });
  const offGrid = registerStepDrop(() => append);
  old();
  oldGrid();
  try {
    expect(hitStepGridDrop(point)).toEqual(append);
    expect(hitPlaylistSoundDrop(point)).toEqual(clip);
    previewPlaylistSoundDrop(clip, "Bell");
    expect(preview).toHaveBeenLastCalledWith(clip, "Bell");
    previewPlaylistSoundDrop(append);
    expect(preview).toHaveBeenLastCalledWith(null, "");
  } finally { off(); offGrid(); }
  expect(hitStepGridDrop(point)).toBeNull();
  expect(hitPlaylistSoundDrop(point)).toBeNull();
  previewPlaylistSoundDrop(clip);
  expect(preview).toHaveBeenCalledTimes(2);
});
