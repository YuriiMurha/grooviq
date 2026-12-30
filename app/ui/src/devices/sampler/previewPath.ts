import type { BlockSound } from "./blocks";

type Schedule = { sound: BlockSound; bpm: number; bar: number; steps: number };

// Native changes the voice immediately, but stages a new schedule only
// for an accepted edit, and swaps it at the next repeat boundary.
export function previewPass(schedule: Schedule, params: Record<string, number>, original: boolean, repeat: boolean) {
  let next = schedule;
  let previous = 0;
  const build = () => previewPath(schedule.sound, params, original, schedule.bpm, schedule.bar, schedule.steps);
  let path = build();
  return {
    reason: path.reason,
    update(current: Schedule, live: Record<string, number>) {
      if (original) return;
      if (repeat && current.sound.stamp !== next.sound.stamp) next = current;
      if (live.tune !== params.tune || live.fine !== params.fine || live.reverse !== params.reverse) {
        params = live;
        path = build();
      }
    },
    frame(position: number) {
      if (position < previous && next !== schedule) {
        schedule = next;
        path = build();
      }
      previous = position;
      return path.frame(position);
    },
  };
}

/** Native progress is a fraction of a pass. Resolve that pass to source
 * frames so the same position can be drawn on Sound and on zoomed Blocks. */
export function previewPath(sound: BlockSound, params: Record<string, number>, original: boolean,
  bpm: number, bar: number, steps: number) {
  const { frames, rate, slices, trim, playback } = sound;
  if (original) return { frame: (p: number) => p < 1 ? Math.floor(frames * p) : null };
  const reverse = params.reverse >= 0.5;
  const start = Math.min(trim.start, trim.end, frames - 1);
  const end = Math.max(trim.start, trim.end, start + 1);
  const slots = slices.flatMap((s, i) => {
    const next = slices[i + 1];
    const limit = next?.start ?? frames, until = next?.trigger ?? frames;
    const lo = Math.max(start, s.start), hi = Math.min(end, limit);
    if (lo >= hi || (playback.mode === "one" && s.id !== playback.id)) return [];
    const speed = 2 ** (s.cents / 1200);
    // map_off_frame: the end of the source interval belongs to the next trigger.
    const map = (f: number) => f === limit ? until : Math.min(until, s.trigger + Math.ceil((f - s.start) / speed));
    const one = playback.mode === "one";
    return [{ lo, hi, a: one ? 0 : map(lo), b: one ? hi - lo : map(hi),
      speed: one ? 1 : speed, reverse: s.reverse !== (playback.mode !== "whole" && reverse), silent: s.muted || !s.gain }];
  });
  const first = slots[0]?.a ?? 0;
  let length = (slots.at(-1)?.b ?? first) - first;
  if (playback.mode === "slices") {
    const ticks = (frame: number) => Math.round((frame - first) * sound.bpm * 16 / rate);
    const perTick = rate / (bpm * 16);
    const tune = 2 ** (((params.tune ?? 0) + (params.fine ?? 0) / 100) / 12);
    length = ticks(first + length);
    for (const slot of slots) {
      slot.a = ticks(slot.a);
      slot.b = ticks(slot.b);
      slot.speed *= perTick * tune;
    }
    const last = slots.filter(s => !s.silent && s.b > s.a).at(-1);
    if (last && last.b > steps * 240 && last.b % bar < 120 && last.a < last.b - last.b % bar) {
      const boundary = last.b - last.b % bar;
      if (last.b === length) length = boundary;
      last.b = boundary;
    }
  }
  const reason = slots.some(s => !s.silent && s.b > s.a) ? undefined : playback.mode === "one"
    ? "The assigned slice is muted, at zero level or outside the trim." : "No audible slices. Check mute, level and trim.";
  return { reason, frame(p: number) {
    if (p >= 1) return null;
    const at = playback.mode === "slices" ? p * length : first + (playback.mode === "whole" && reverse
      ? length - 1 - Math.floor(p * length) : p * length);
    const slot = slots.find(s => s.a <= at && at < s.b);
    if (!slot || slot.silent) return null;
    const offset = Math.floor((at - slot.a) * slot.speed);
    if (offset >= slot.hi - slot.lo) return null;
    return slot.reverse ? slot.hi - 1 - offset : slot.lo + offset;
  } };
}
