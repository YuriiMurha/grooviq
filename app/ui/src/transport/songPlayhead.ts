import type { ArrangementPage, LoopRegion } from "../api/arrangement";
import { IPC_LIMITS } from "../api/generated/contract";

const STEP_TICKS = 240;
type Song = Pick<ArrangementPage, "tracks" | "clips" | "total">;
type Span = { start: number; end: number; offset: number };

/** Subtract output delay before clamping. Only a previous loop pass can supply a tail
 * before the start. Reset hasWrapped on playback start, seek or loop replacement. */
export function heardSongTick(
  position: number | bigint,
  latencyTicks: number,
  loop: Readonly<LoopRegion> | null,
  hasWrapped: boolean,
): number {
  const heard = Number(position) - latencyTicks;
  if (!loop?.enabled || loop.endTick <= loop.startTick) return Math.max(0, heard);
  const start = loop.startTick;
  if (heard < start && !hasWrapped) return start;
  const length = loop.endTick - start;
  const phase = (heard - start) % length;
  return (phase < 0 ? loop.endTick : start) + phase;
}

/** Build once per complete song snapshot, pattern selection or source length change. */
export function songPlayhead(song: Song, pattern: number, steps: number) {
  const period = steps * STEP_TICKS;
  const spans: Span[] = [];
  if (song.total === song.clips.length && Number.isInteger(steps) && steps > 0 && steps <= IPC_LIMITS.maxSteps) {
    const audible = new Set(song.tracks.filter(track => !track.mute).map(track => track.id));
    const clips: (Span & { id: number })[] = [];
    for (const { id, track, startTick, muted, content } of song.clips) {
      if (muted || !audible.has(track) || content.type !== "pattern" || content.pattern !== pattern) continue;
      clips.push({ id, start: startTick, end: startTick + content.lengthTicks, offset: content.offsetTick % period });
    }

    // The engine plays every overlap. A single cursor follows the latest onset, then the
    // highest clip ID. Keep covered clips until their ends so their original phase resumes.
    clips.sort((a, b) => a.start - b.start || a.id - b.id);
    const active: Span[] = [];
    let cursor = 0;
    function advance(until: number) {
      while (active.length) {
        const top = active[active.length - 1];
        const end = Math.min(top.end, until);
        if (cursor < end) spans.push({ start: cursor, end, offset: (cursor - top.start + top.offset) % period });
        if (top.end > until) break;
        cursor = Math.max(cursor, top.end);
        active.pop();
      }
    }
    for (const clip of clips) {
      advance(clip.start);
      active.push(clip);
      cursor = clip.start;
    }
    advance(Infinity);
  }

  // The song horizon fits in a Number. Keep fractional roll positions between live frames.
  function tickAt(heard: number | bigint): number | null {
    const tick = Number(heard);
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid].start <= tick) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return null;
    const span = spans[lo - 1];
    if (tick >= span.end) return null;
    return (tick - span.start + span.offset) % period;
  }

  function stepAt(heard: number | bigint): number | null {
    const tick = tickAt(heard);
    return tick === null ? null : Math.floor(tick / STEP_TICKS);
  }

  return { tickAt, stepAt };
}
