import type { MeterSource } from "./mixerModel";

const FLOOR_DB = -60;

function barLength(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.min(1, Math.max(0, (20 * Math.log10(peak) - FLOOR_DB) / -FLOOR_DB));
}

type Paint = (left: number, right: number, clips: number) => void;
type Strip = { paint: Paint; left: number; right: number; clips: number };

export function createMixerStripMeters() {
  const strips = new Map<string, Strip>();
  const dirty = new Set<string>();
  const peaks = new Float32Array(2);
  let source: MeterSource | undefined;
  let connected = false;
  let frame: number | null = null;
  let wake: ReturnType<typeof setTimeout> | null = null;
  let wakeAt = Infinity;

  function inspect(id: string, strip: Strip, time: number, paint: boolean): number {
    const expiresAt = source?.read(id, peaks, time) ?? null;
    const left = expiresAt === null ? 0 : barLength(peaks[0]);
    const right = expiresAt === null ? 0 : barLength(peaks[1]);
    const clips = expiresAt === null ? 0 : Number(peaks[0] >= 1) | (Number(peaks[1] >= 1) << 1);
    const changed = left !== strip.left || right !== strip.right || clips !== strip.clips;
    if (paint) {
      if (changed) {
        strip.paint(left, right, clips);
        strip.left = left;
        strip.right = right;
        strip.clips = clips;
      }
    } else if (changed) dirty.add(id);
    else dirty.delete(id);
    return left > 0 || right > 0 ? expiresAt ?? Infinity : Infinity;
  }

  function draw() {
    frame = null;
    // At paint time a pending sample may already have expired.
    const time = performance.now();
    for (const id of dirty) {
      const strip = strips.get(id);
      if (strip) inspect(id, strip, time, true);
    }
    dirty.clear();
  }

  function invalidate(id?: string) {
    if (!connected) return;
    const time = performance.now();
    let expiresAt = Infinity;
    if (id === undefined) {
      for (const [nodeId, strip] of strips) expiresAt = Math.min(expiresAt, inspect(nodeId, strip, time, false));
    } else {
      const strip = strips.get(id);
      if (strip) expiresAt = inspect(id, strip, time, false);
    }
    // Leave an earlier wake in place when an identical sample extends its lifetime.
    if (expiresAt < wakeAt) {
      if (wake !== null) clearTimeout(wake);
      wakeAt = expiresAt;
      wake = setTimeout(() => {
        wake = null;
        wakeAt = Infinity;
        invalidate();
      }, Math.ceil(expiresAt - time));
    }
    if (dirty.size > 0 && frame === null) frame = requestAnimationFrame(draw);
  }

  return {
    setStrip(id: string, paint: Paint | null) {
      if (paint) {
        strips.set(id, { paint, left: -1, right: -1, clips: -1 });
        invalidate(id);
      } else {
        strips.delete(id);
        dirty.delete(id);
      }
    },
    connect(meters: MeterSource | undefined) {
      source = meters;
      connected = true;
      const unsubscribe = source?.subscribePeaks(invalidate);
      invalidate();
      return () => {
        connected = false;
        source = undefined;
        unsubscribe?.();
        if (frame !== null) cancelAnimationFrame(frame);
        if (wake !== null) clearTimeout(wake);
        frame = wake = null;
        wakeAt = Infinity;
        dirty.clear();
      };
    },
  };
}
