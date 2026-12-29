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

// Off keeps unit speed. A short slot hides the tail. A long slot ends
// in silence. Both map to the next boundary for the trim grips.
function convert({ slices, frames }: BlockSound, frame: number, from: "start" | "trigger", to: "start" | "trigger", slot?: number) {
  let i = slot ?? 0;
  if (slot === undefined) {
    if (frame >= frames) return frames;
    while (i + 1 < slices.length && slices[i + 1][from] <= frame) i++;
  }
  const slice = slices[i];
  return Math.min(slices[i + 1]?.[to] ?? frames, slice[to] + Math.max(0, frame - slice[from]));
}

export const sourceFrame = (sound: BlockSound, time: number, slot?: number) => convert(sound, time, "trigger", "start", slot);
export const timeFrame = (sound: BlockSound, source: number) => convert(sound, source, "start", "trigger");
export const audibleStart = (sound: BlockSound, frame: number) =>
  frame < sound.frames && sourceFrame(sound, timeFrame(sound, frame)) === frame;

export function peakRange(sound: BlockSound, view: FrameRange, width: number) {
  if (!width || (view.start === 0 && view.end === sound.frames)) return null;
  const audible = visibleBlocks(sound, view, width).filter(b => b.end > b.start);
  if (!audible.length) return null;
  const start = Math.floor(audible[0].start);
  const end = Math.ceil(audible[audible.length - 1].end);
  return { start, end, bins: Math.min(4096, end - start, Math.ceil(width)) };
}

export type VisibleBlock = FrameRange & { slice: SliceBlock; left: number; right: number; waveRight: number };

export function visibleBlocks(sound: BlockSound, view: FrameRange, width: number): VisibleBlock[] {
  const { slices, frames } = sound;
  const x = (frame: number) => (frame - view.start) / (view.end - view.start) * width;
  const result: VisibleBlock[] = [];
  for (const [i, slice] of slices.entries()) {
    const next = slices[i + 1];
    const a = Math.max(view.start, slice.trigger);
    const b = Math.min(view.end, next?.trigger ?? frames);
    if (b <= a) continue;
    // Both endpoints belong to this block, even when b is the next trigger.
    const start = sourceFrame(sound, a, i), end = sourceFrame(sound, b, i);
    result.push({ slice, left: x(a), right: x(b), waveRight: x(a + (end - start)), start, end });
  }
  return result;
}
