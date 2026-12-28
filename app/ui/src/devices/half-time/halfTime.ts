import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import type { TimeSignature } from "../../api/project";
import type { LiveFrame } from "../../live/decode";

export const EFFECT = "half_time";
const bars = ["¼ bar", "½ bar", "1 bar", "2 bars"];
export const quarters = [1, 2, 4, 8];
const notes = quarters.map(n => `${n} quarter note${n === 1 ? "" : "s"}`);

export function windowUnits(signature: TimeSignature) {
  return signature.beats === 4 && signature.unit === 4
    ? { labels: bars, counts: undefined }
    : { labels: notes, counts: quarters };
}
export const PARAMS = [
  { id: "speed", min: 0, max: 1, default: 0, stepped: true },
  { id: "window", min: 0, max: 3, default: 2, stepped: true },
  { id: "smoothing", min: 0, max: 100, default: 25, stepped: false },
  { id: "mix", min: 0, max: 1, default: 1, stepped: false },
  { id: "output_db", min: -24, max: 12, default: 0, stepped: false },
  { id: "bpm", min: 20, max: 400, default: 120, stepped: false },
] as const;
export const INIT = PARAMS.map(p => p.default);

export function validBank(params: readonly number[]) {
  return params.length === PARAMS.length && PARAMS.every(({ min, max }, i) =>
    Number.isFinite(params[i]) && params[i] >= min && params[i] <= max);
}

// The grid is fixed in quarter notes, even in a project with a different time signature.
export function timing(params: readonly number[], hostBpm: number) {
  const speed = Math.round(Math.fround(params[0]));
  const window = Math.round(Math.fround(params[1]));
  const ratio = speed === 0 ? 0.5 : 0.25;
  const quarterNotes = quarters[window];
  const bpm = hostBpm >= 20 && hostBpm <= 400 ? hostBpm : params[5];
  const seconds = quarterNotes * 60 / bpm;
  return { speed, window, ratio, quarterNotes, seconds, sourceSeconds: seconds * ratio };
}

export type Timing = ReturnType<typeof timing>;

// Each tick marks a sixteenth note of the source. The same ticks spread out during replay.
export function ticks(model: Timing, playback: boolean) {
  const count = model.quarterNotes * 4 * (playback ? model.ratio : 1);
  return Array.from({ length: count }, (_, i) => ({ x: i / count, beat: i % 4 === 0 }));
}

export function transport(frame: LiveFrame | null | undefined, now: number) {
  if (frame?.receivedAt === undefined || now - frame.receivedAt >= 250) return "unavailable";
  return frame.playing ? "playing" : "stopped";
}

// Only a snapshot labelled during a write can bridge the wait for the next meter lease.
export function keepLastReading(held: boolean, resumedAt: number, now: number) {
  return held && now - resumedAt < 250;
}

export type Point = { time: number; before: number; after: number };
export function sample(capture: MixerInsertMeterCapture, time: number): Point {
  return { time, before: Math.max(...capture.before), after: Math.max(...capture.after) };
}

export function signalPlot(points: readonly Point[], seconds: number) {
  const end = points.at(-1)?.time ?? 0;
  const start = end - seconds * 1000;
  const y = (peak: number) => Math.min(60, Math.max(0, 12 - 20 * Math.log10(peak)));
  return points.filter(p => p.time >= start).map(p => ({
    x: (p.time - start) / (end - start) * 400,
    input: y(p.before), output: y(p.after),
  }));
}
