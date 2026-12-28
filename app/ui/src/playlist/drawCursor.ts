import { MAX_SONG_TICKS, snapTick, type PatternPreview, type PlaylistView, type Rect } from "./geometry";
import { patternPlacement } from "./patternDrop";
import type { RenderClip } from "./viewport";

export type DrawCell = Readonly<{ tick: number; trackIndex: number }>;
export type DrawArrow = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

const lastTrack = (trackCount: number) => Math.min(trackCount, 255);
const lastTick = (quantum: number) => Math.floor((MAX_SONG_TICKS - 1) / quantum) * quantum;

export function startDrawCell(view: PlaylistView, trackCount: number, quantum: number): DrawCell {
  return {
    tick: Math.min(lastTick(quantum), Math.ceil(view.scrollTick / quantum) * quantum),
    trackIndex: Math.min(lastTrack(trackCount), Math.ceil(view.scrollTrack)),
  };
}

export function moveDrawCell(cell: DrawCell, key: DrawArrow | null, trackCount: number, quantum: number): DrawCell {
  const ticks = key === "ArrowLeft" ? -quantum : key === "ArrowRight" ? quantum : 0;
  const rows = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
  return {
    tick: snapTick(cell.tick + ticks, quantum, 0, lastTick(quantum)),
    trackIndex: Math.max(0, Math.min(lastTrack(trackCount), cell.trackIndex + rows)),
  };
}

export function clipAtDrawCell(clips: readonly RenderClip[], cell: DrawCell): (RenderClip & { id: number }) | null {
  // Match pointer hit order. An overlapping clip paints over earlier clips, whatever its kind.
  for (let index = clips.length - 1; index >= 0; index--) {
    const clip = clips[index];
    if (clip.id !== null && clip.trackIndex === cell.trackIndex &&
        clip.startTick <= cell.tick && cell.tick < clip.startTick + clip.lengthTicks) {
      return { ...clip, id: clip.id };
    }
  }
  return null;
}

export function drawPlacement(
  source: Readonly<{ id: number; name: string; steps: number }>, tick: number, row: number, trackCount: number, quantum: number, barTicks: number,
): PatternPreview {
  const { startTick, trackIndex, lengthTicks } = patternPlacement(tick, row, trackCount, quantum, barTicks, source.steps);
  return {
    id: null, trackIndex, name: source.name, startTick, muted: false,
    content: { type: "pattern", pattern: source.id, offsetTick: 0, lengthTicks },
  };
}

export function drawCellRect(cell: DrawCell, view: PlaylistView, quantum: number): Rect {
  return {
    x: (cell.tick - view.scrollTick) * view.tickWidth,
    y: (cell.trackIndex - view.scrollTrack) * view.rowHeight + 18,
    width: Math.min(quantum, MAX_SONG_TICKS - cell.tick) * view.tickWidth,
    height: view.rowHeight - 22,
  };
}
