/** One pending frame for scene changes, with a continuous read only while the playhead is visible. */
export function createGridWake(
  readPlayhead: () => number | null,
  draw: (playhead: number | null) => boolean,
  requestFrame = requestAnimationFrame,
  cancelFrame = cancelAnimationFrame,
) {
  let pending: number | null = null;
  let shown: number | null = null;
  let dirty = false;
  const schedule = () => {
    if (pending === null) pending = requestFrame(tick);
  };
  const tick = () => {
    pending = null;
    const playhead = readPlayhead();
    if (playhead !== null) schedule();
    if ((dirty || playhead !== shown) && draw(playhead)) {
      dirty = false;
      shown = playhead;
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
