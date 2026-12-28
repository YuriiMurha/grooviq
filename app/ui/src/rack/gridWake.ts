import { flashAt } from "./playheadColumn";

/** The playhead as the grid reads it, every frame while the transport plays. */
interface PlayheadSource {
  /** What is heard now, in steps from the pattern's start (2.5: halfway through the third step),
   * or `null` while stopped. */
  read: () => number | null;
  /** Whether this step's column has a hit to flash. */
  hit: (step: number) => boolean;
  /** Whether the person asked for reduced motion. */
  still: () => boolean;
}

/** One pending frame for scene changes, with a continuous read only while the playhead is visible.
 * A frame draws when the scene changed, the playhead reached another step, or the flash of a hit
 * under it moved. `changed` tells `draw` that the scene did, so the cells need rebuilding. */
export function createGridWake(
  playhead: PlayheadSource,
  draw: (step: number | null, flash: number, changed: boolean) => boolean,
  requestFrame = requestAnimationFrame,
  cancelFrame = cancelAnimationFrame,
) {
  let pending: number | null = null;
  let shownStep: number | null = null;
  let shownFlash = 0;
  let dirty = false;
  const schedule = () => {
    if (pending === null) pending = requestFrame(tick);
  };
  const tick = () => {
    pending = null;
    const position = playhead.read();
    let step: number | null = null;
    let flash = 0;
    if (position !== null) {
      schedule();
      step = Math.floor(position);
      if (playhead.hit(step)) flash = flashAt(position - step, playhead.still());
    }
    if ((dirty || step !== shownStep || flash !== shownFlash) && draw(step, flash, dirty)) {
      dirty = false;
      shownStep = step;
      shownFlash = flash;
    }
  };
  return {
    markDirty() {
      dirty = true;
      schedule();
    },
    startPlayback: schedule,
    cancel() {
      if (pending !== null) cancelFrame(pending);
      pending = null;
    },
  };
}
