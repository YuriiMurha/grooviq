import type { SamplerView } from "../../api/sampler";
import type { BlockSound, SliceBlock } from "./blocks";

export type FrameRange = { start: number; end: number };
export type Face = "blocks" | "sound";

// TrimIdentity and SamplerStamp::same_source compare generation, channel
// instance and sample. Keep the opaque decimal IDs out of JS numbers.
export function sourceIdentity(stamp: string) {
  return /^(\d+:\d+:\d+):\d+$/.exec(stamp)?.[1] ?? "unknown:" + stamp;
}

export function blockSound(view: SamplerView): BlockSound | null {
  const { trim, rate, recipe, bpm } = view;
  const { frames, stamp } = trim;
  if (!frames || !rate || view.quarantined) return null;
  const mode = recipe?.mode;
  return {
    frames, rate, stamp, bpm: recipe?.tempo?.bpm ?? bpm,
    trim: recipe ? { start: recipe.start, end: recipe.end }
      : { start: Math.round(trim.start * frames), end: Math.round(trim.end * frames) },
    playback: mode?.kind === "one" ? { mode: "one", id: mode.slice } : { mode: mode?.kind ?? "whole" },
    slices: recipe ? recipe.slices.map(({ start, trigger, key, settings: { slice, ...values } }) =>
      ({ start, trigger, key, id: slice, ...values }))
      : [{ id: "uncut", start: 0, trigger: 0, key: 60, gain: 1, cents: 0, fadeOut: 0, reverse: false, muted: false }],
  };
}

export function initialFace(sound: BlockSound | null): Face {
  return sound && (sound.slices.length > 1 || sound.frames >= 1.5 * sound.rate) ? "blocks" : "sound";
}

/** Keep fractional frames across wheel events. Round only at the source request or edit. */
export function moveView(view: FrameRange, frames: number, pages: number, zoom = 1, anchor = 0.5): FrameRange {
  const span = view.end - view.start;
  const next = Math.min(frames, Math.max(Math.min(frames, 16), span / zoom));
  const start = Math.max(0, Math.min(frames - next, view.start + pages * span + (span - next) * anchor));
  return { start, end: start + next };
}

function interpolate(x: number, a: number, b: number, from: number, to: number) {
  return from + (x - a) / (b - a) * (to - from);
}

// Moving a timing flag changes the space occupied by the block, never its source samples.
function convert({ slices, frames }: BlockSound, frame: number, from: "start" | "trigger", to: "start" | "trigger") {
  let i = 0;
  while (i + 1 < slices.length && slices[i + 1][from] <= frame) i++;
  const a = slices[i], b = slices[i + 1];
  return interpolate(Math.max(0, Math.min(frames, frame)), a[from], b?.[from] ?? frames, a[to], b?.[to] ?? frames);
}

export const sourceFrame = (sound: BlockSound, time: number) => convert(sound, time, "trigger", "start");
export const timeFrame = (sound: BlockSound, source: number) => convert(sound, source, "start", "trigger");

export function peakRange(sound: BlockSound, view: FrameRange, width: number) {
  if (!width || (view.start === 0 && view.end === sound.frames)) return null;
  const start = Math.floor(sourceFrame(sound, view.start));
  const end = Math.ceil(sourceFrame(sound, view.end));
  return { start, end, bins: Math.min(4096, end - start, Math.ceil(width)) };
}

export type VisibleBlock = FrameRange & { slice: SliceBlock; left: number; right: number };

export function visibleBlocks({ slices, frames }: BlockSound, view: FrameRange, width: number): VisibleBlock[] {
  const x = (frame: number) => (frame - view.start) / (view.end - view.start) * width;
  const result: VisibleBlock[] = [];
  for (const [i, slice] of slices.entries()) {
    const next = slices[i + 1];
    const end = next?.trigger ?? frames;
    const a = Math.max(view.start, slice.trigger);
    const b = Math.min(view.end, end);
    if (b <= a) continue;
    const source = (t: number) => interpolate(t, slice.trigger, end, slice.start, next?.start ?? frames);
    result.push({ slice, left: x(a), right: x(b), start: source(a), end: source(b) });
  }
  return result;
}
