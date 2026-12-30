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

function slotAt(sound: BlockSound, frame: number, field: "trigger" | "start") {
  let i = 0;
  while (i + 1 < sound.slices.length && sound.slices[i + 1][field] <= frame) i++;
  return i;
}

// In Off a reverse voice begins at the far end. Leave the wave in file
// order, but show the portion it actually plays when the slot is short.
function waveOrigin({ slices, frames, trim }: BlockSound, i: number) {
  const s = slices[i], next = slices[i + 1];
  if (!s.reverse) return s.start;
  const limit = Math.min(next?.start ?? frames, trim.end);
  const offset = Math.max(0, trim.start - s.start);
  const length = Math.min(limit - s.start, (next?.trigger ?? frames) - s.trigger) - offset;
  if (length <= 0) return s.start;
  // The heard interval starts at the forward Start grip. Include the
  // dimmed distance before it when indexing the wave from the trigger.
  return Math.max(s.start, trim.start, limit - length) - offset;
}

export function sourceFrame(sound: BlockSound, time: number, mode: "trim" | "wave" = "wave", slot?: number) {
  if (slot === undefined && time >= sound.frames) return sound.frames;
  const i = slot ?? slotAt(sound, time, "trigger");
  const origin = mode === "trim" ? sound.slices[i].start : waveOrigin(sound, i);
  return Math.min(sound.slices[i + 1]?.start ?? sound.frames, origin + Math.max(0, time - sound.slices[i].trigger));
}

export function timeFrame(sound: BlockSound, source: number, mode: "trim" | "wave" = "wave") {
  if (source >= sound.frames) return sound.frames;
  const i = slotAt(sound, source, "start");
  const origin = mode === "trim" ? sound.slices[i].start : waveOrigin(sound, i);
  return Math.min(sound.slices[i + 1]?.trigger ?? sound.frames, sound.slices[i].trigger + Math.max(0, source - origin));
}

// A split always inherits its left neighbour's trigger offset.
export function knifeFrame(sound: BlockSound, time: number) {
  if (time < 0 || time >= sound.frames) return NaN;
  const i = slotAt(sound, time, "trigger");
  const s = sound.slices[i], frame = s.start + time - s.trigger;
  return frame < (sound.slices[i + 1]?.start ?? sound.frames) ? frame : NaN;
}

export function audibleStart(sound: BlockSound, frame: number) {
  const i = slotAt(sound, frame, "start");
  return waveOrigin(sound, i) === sound.slices[i].start && knifeFrame(sound, timeFrame(sound, frame)) === frame;
}

export function peakRanges(sound: BlockSound, view: FrameRange, width: number) {
  const ranges: (FrameRange & { bins: number })[] = [];
  if (!width || (view.start === 0 && view.end === sound.frames)) return ranges;
  for (const block of visibleBlocks(sound, view, width)) {
    if (block.end <= block.start) continue;
    const start = Math.floor(block.start), end = Math.ceil(block.end);
    const last = ranges.at(-1);
    if (last?.end === start) last.end = end;
    else ranges.push({ start, end, bins: 0 });
  }
  const total = ranges.reduce((sum, r) => sum + r.end - r.start, 0);
  let bins = Math.min(4096, total, Math.max(ranges.length, Math.ceil(width)));
  let remaining = total;
  for (const [i, range] of ranges.entries()) {
    const length = range.end - range.start;
    range.bins = Math.max(1, Math.min(bins - (ranges.length - i - 1), Math.round(length * bins / remaining)));
    remaining -= length;
    bins -= range.bins;
  }
  return ranges;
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
    const start = sourceFrame(sound, a, "wave", i), end = sourceFrame(sound, b, "wave", i);
    result.push({ slice, left: x(a), right: x(b), waveRight: x(a + (end - start)), start, end });
  }
  return result;
}
