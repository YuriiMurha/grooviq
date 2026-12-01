import { localPoint, MAX_SONG_TICKS, snapTick, tickAtX, type PlaylistView, type Point } from "./geometry";

export function patternDropPosition(
  client: Point,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  view: PlaylistView,
  trackCount: number,
  quantum: number,
  barTicks: number,
) {
  const point = localPoint(client, rect, view);
  const row = Math.floor(point.y / view.rowHeight + view.scrollTrack);
  return {
    trackIndex: Math.max(0, Math.min(row, trackCount, 255)),
    startTick: snapTick(tickAtX(point.x, view), quantum, 0, MAX_SONG_TICKS - barTicks),
  };
}
