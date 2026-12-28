import type { MeterSource } from "./mixerModel";

const FLOOR_DB = -60;

function barLength(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.min(1, Math.max(0, (20 * Math.log10(peak) - FLOOR_DB) / -FLOOR_DB));
}

type Paint = (left: number, right: number, clips: number) => void;
type Strip = {
  paint: Paint; left: number; right: number; clips: number;
  peakL: number; peakR: number; untilL: number; untilR: number;
};

export function createMixerStripMeters() {
  const strips = new Map<string, Strip>();
  const dirty = new Set<string>();
  const peaks = new Float32Array(2);
  let source: MeterSource | undefined;
  let connected = false;
  let frame: number | null = null;
  let wake: ReturnType<typeof setTimeout> | null = null;
  let wakeAt = Infinity;

  function inspect(id: string, strip: Strip, time: number, paint: boolean, packet = false): number {
    const expiresAt = source?.read(id, peaks, time) ?? null;
    if (expiresAt === null || time >= strip.untilL) strip.peakL = 0;
    if (expiresAt === null || time >= strip.untilR) strip.peakR = 0;
    const currentL = expiresAt === null ? 0 : peaks[0];
    const currentR = expiresAt === null ? 0 : peaks[1];
    const l = Math.max(currentL, strip.peakL);
    const r = Math.max(currentR, strip.peakR);
    const left = barLength(l);
    const right = barLength(r);
    const clips = Number(l >= 1) | (Number(r >= 1) << 1);
    const changed = left !== strip.left || right !== strip.right || clips !== strip.clips;
    if (paint) {
      // If the last packet was quieter, settle to it next frame even if the stream stalls.
      strip.peakL = strip.peakR = 0;
      if (l === currentL && r === currentR) dirty.delete(id);
      if (changed) {
        strip.paint(left, right, clips);
        strip.left = left;
        strip.right = right;
        strip.clips = clips;
      }
    } else if (changed) {
      dirty.add(id);
      // Only a targeted update contributes a peak. A track-cache refresh can reread
      // Master, but must never renew the deadline of an earlier high channel.
      if (packet && expiresAt !== null) {
        if (currentL >= strip.peakL) { strip.peakL = currentL; strip.untilL = expiresAt; }
        if (currentR >= strip.peakR) { strip.peakR = currentR; strip.untilR = expiresAt; }
      }
    }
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
    if (dirty.size > 0) frame = requestAnimationFrame(draw);
  }

  function invalidate(id?: string) {
    if (!connected) return;
    const time = performance.now();
    let expiresAt = Infinity;
    if (id === undefined) {
      for (const [nodeId, strip] of strips) expiresAt = Math.min(expiresAt, inspect(nodeId, strip, time, false));
    } else {
      const strip = strips.get(id);
      if (strip) expiresAt = inspect(id, strip, time, false, true);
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
        strips.set(id, { paint, left: -1, right: -1, clips: -1, peakL: 0, peakR: 0, untilL: 0, untilR: 0 });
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
        for (const strip of strips.values()) strip.peakL = strip.peakR = 0;
        dirty.clear();
      };
    },
  };
}
