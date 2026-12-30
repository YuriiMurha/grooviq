import { localPoint, MAX_SONG_TICKS, snapTick, tickAtX, type PlaylistView, type Point } from "./geometry";
import type { RenderClip } from "./viewport";

const TICKS_PER_STEP = 240;
const MAX_TRACKS = 256;
type Lanes = readonly (readonly Pick<RenderClip, "startTick" | "lengthTicks">[])[];
export type PatternPlacement = Readonly<{
  startTick: number;
  lengthTicks: number;
  requestedTrack: number;
  trackIndex: number | null;
  dragEnd: number;
}>;

export function patternDropPosition(
  client: Point,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  view: PlaylistView,
  lanes: Lanes,
  quantum: number,
  barTicks: number,
  steps: number,
) {
  const point = localPoint(client, rect, view);
  const row = Math.floor(point.y / view.rowHeight + view.scrollTrack);
  return patternPlacement(tickAtX(point.x, view), row, lanes, quantum, barTicks, steps);
}

/** Keep the snapped start fixed while looking down the rack. A pencil drag
 * uses the gap on the original track, even when no full pattern fits. */
export function patternPlacement(tick: number, row: number, lanes: Lanes, quantum: number, barTicks: number, steps: number): PatternPlacement {
  const lengthTicks = Math.max(1, Math.ceil(steps * TICKS_PER_STEP / barTicks)) * barTicks;
  const startTick = snapTick(tick, quantum, 0, MAX_SONG_TICKS - lengthTicks);
  const requestedTrack = Math.max(0, Math.min(row, lanes.length, MAX_TRACKS - 1));
  return placementForSpan(requestedTrack, lanes, startTick, lengthTicks);
}

/** For an already snapped start and the complete clip duration. Touching edges fit. */
export function placementForSpan(requestedTrack: number, lanes: Lanes, startTick: number, lengthTicks: number): PatternPlacement {
  let dragEnd = MAX_SONG_TICKS;
  let trackIndex = requestedTrack;
  for (; trackIndex < lanes.length; trackIndex++) {
    let fits = true;
    for (const clip of lanes[trackIndex]) {
      if (clip.startTick + clip.lengthTicks <= startTick) continue;
      if (trackIndex === requestedTrack) dragEnd = Math.min(dragEnd, clip.startTick);
      if (clip.startTick < startTick + lengthTicks) {
        fits = false;
        if (trackIndex !== requestedTrack) break;
      }
    }
    if (fits) break;
  }
  return { startTick, lengthTicks, requestedTrack, trackIndex: trackIndex < MAX_TRACKS ? trackIndex : null, dragEnd };
}
