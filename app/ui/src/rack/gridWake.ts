import { TICKS_PER_STEP, flashAt } from "./playheadColumn";

/** The playhead as the grid reads it, every frame while the transport plays. */
interface PlayheadSource {
  /** What is heard now, in ticks from the pattern's start, or `null` while stopped. Negative until
   * the start of playback is heard: the column waits on the first step. */
  read: () => number | null | undefined; // undefined: playing a gap in the selected pattern
  /** How many ticks into this step its hits sound, or `null` when nothing in its column flashes. */
  onset: (step: number) => number | null;
  /** Whether the person asked for reduced motion. */
  still: () => boolean;
  /** False while a gesture holds the view. Retry on the next frame, without repainting. */
  follow?: (step: number) => boolean;
}

/** One pending frame for scene changes, with a continuous read only while playing.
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
  let pagePending = false;
  const schedule = () => {
    if (pending === null) pending = requestFrame(tick);
  };
  const tick = () => {
    pending = null;
    const position = playhead.read();
    let step: number | null = null;
    let flash = 0;
    if (position !== null) schedule();
    if (position != null) {
      step = Math.max(0, Math.floor(position / TICKS_PER_STEP));
      const since = position - step * TICKS_PER_STEP - (playhead.onset(step) ?? Infinity);
      if (since >= 0) flash = flashAt(since / TICKS_PER_STEP, playhead.still());
    }
    if (playhead.follow && (pagePending || dirty || step !== shownStep)) {
      pagePending = step !== null && !playhead.follow(step);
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
    startPlayback() {
      pagePending = true;
      schedule();
    },
    cancel() {
      if (pending !== null) cancelFrame(pending);
      pending = null;
    },
  };
}
