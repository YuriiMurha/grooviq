import { localPoint, MAX_SONG_TICKS, snapTick, tickAtX, type PlaylistView, type Point } from "./geometry";

const TICKS_PER_STEP = 240;

export function patternDropPosition(
  client: Point,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  view: PlaylistView,
  trackCount: number,
  quantum: number,
  barTicks: number,
  steps: number,
) {
  const point = localPoint(client, rect, view);
  const row = Math.floor(point.y / view.rowHeight + view.scrollTrack);
  const lengthTicks = Math.max(1, Math.ceil(steps * TICKS_PER_STEP / barTicks)) * barTicks;
  return {
    lengthTicks,
    trackIndex: Math.max(0, Math.min(row, trackCount, 255)),
    startTick: snapTick(tickAtX(point.x, view), quantum, 0, MAX_SONG_TICKS - lengthTicks),
  };
}
