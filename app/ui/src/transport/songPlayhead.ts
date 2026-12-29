import type { LiveFrame } from "../live/decode";
import type { ArrangementPage, LoopRegion } from "../api/arrangement";
import { IPC_LIMITS } from "../api/generated/contract";

const STEP_TICKS = 240;
type Song = Pick<ArrangementPage, "tracks" | "clips" | "total">;
type Clip = { start: number; end: number; offset: number };
type Span = { start: number; end: number; clip: Clip };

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
    const clips: (Clip & { id: number })[] = [];
    for (const { id, track, startTick, muted, content } of song.clips) {
      if (muted || !audible.has(track) || content.type !== "pattern" || content.pattern !== pattern) continue;
      clips.push({ id, start: startTick, end: startTick + content.lengthTicks, offset: content.offsetTick % period });
    }

    // The engine plays every overlap. A single cursor follows the latest onset, then the
    // highest clip ID. Keep covered clips until their ends so their original phase resumes.
    clips.sort((a, b) => a.start - b.start || a.id - b.id);
    const active: Clip[] = [];
    let cursor = 0;
    function advance(until: number) {
      while (active.length) {
        const top = active[active.length - 1];
        const end = Math.min(top.end, until);
        if (cursor < end) spans.push({ start: cursor, end, clip: top });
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
  function clipAt(heard: number | bigint): Clip | null {
    const tick = Number(heard);
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid].start <= tick) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return null;
    const span = spans[lo - 1];
    return tick < span.end ? span.clip : null;
  }

  function locate(heard: number | bigint, result?: SongPosition): number | null {
    const clip = clipAt(heard);
    if (!clip) return null;
    const elapsed = Number(heard) - clip.start;
    if (result) result.elapsed = elapsed;
    return (elapsed + clip.offset) % period;
  }

  const tickAt = (heard: number | bigint) => locate(heard);

  function stepAt(heard: number | bigint): number | null {
    const tick = tickAt(heard);
    return tick === null ? null : Math.floor(tick / STEP_TICKS);
  }

  return { locate, tickAt, stepAt };
}

type Snapshot = Song & Pick<ArrangementPage, "generation" | "revision" | "loopRegion">;
type Packet = Pick<LiveFrame, "playing" | "positionTicks" | "appliedSeekId" | "outputLatencyFrames">;
type SongPosition = { tick: number; elapsed: number };

/** One instance for both canvases. Observations never expand the arrangement. */
export class SongReader {
  private snapshot: Snapshot | null = null;
  private pattern = 0;
  private steps = 0;
  private index: ReturnType<typeof songPlayhead> | null = null;
  private readonly result: SongPosition = { tick: 0, elapsed: 0 };
  private previous: Packet | null = null;
  private wraps = 0;
  private start = 0;
  // The engine repeats this receipt across loop changes and reconnects.
  private lastAppliedSeekId = 0n;
  private seekId = 0n;
  private target = 0;

  update(snapshot: Snapshot | null, pattern: number, steps: number) {
    const old = this.snapshot;
    const a = old?.loopRegion, b = snapshot?.loopRegion;
    if (old?.generation !== snapshot?.generation || a?.enabled !== b?.enabled ||
        a?.startTick !== b?.startTick || a?.endTick !== b?.endTick) this.reset();
    if (this.index && (old?.generation !== snapshot?.generation || old?.tracks !== snapshot?.tracks ||
        old?.clips !== snapshot?.clips || old?.total !== snapshot?.total ||
        this.pattern !== pattern || this.steps !== steps)) this.index = null;
    this.snapshot = snapshot;
    this.pattern = pattern;
    this.steps = steps;
  }

  reset() {
    this.previous = null;
    this.wraps = 0;
    this.start = 0;
    this.seekId = 0n;
  }

  // The first packet after a seek can arrive several ticks past its actual target.
  admittedSeek(id: bigint, target: number) {
    this.seekId = id;
    const loop = this.snapshot?.loopRegion;
    this.target = loop?.enabled ? Math.max(loop.startTick, Math.min(target, loop.endTick - 1)) : target;
    if (this.previous?.playing && this.previous.appliedSeekId === id) this.start = this.target;
  }

  observe(frame: Packet) {
    const before = this.previous;
    this.previous = frame;
    const sought = frame.appliedSeekId !== 0n && frame.appliedSeekId !== this.lastAppliedSeekId;
    if (sought) this.lastAppliedSeekId = frame.appliedSeekId;
    if (!frame.playing) {
      this.wraps = 0;
      this.start = Number(frame.positionTicks);
    } else if (sought) {
      this.wraps = 0;
      this.start = frame.appliedSeekId === this.seekId ? this.target : Number(frame.positionTicks);
    } else if (before && frame.positionTicks < before.positionTicks) {
      if (before.playing && this.snapshot?.loopRegion?.enabled) this.wraps++;
      else this.start = 0;
    }
  }

  /** Valid until the next read. elapsed limits flashes to onsets heard in this clip and pass. */
  read(frame: Packet, bpm: number, rate: number, advance = 0): Readonly<SongPosition> | null {
    const song = this.snapshot;
    if (!song || !frame.playing) return null;
    this.index ??= songPlayhead(song, this.pattern, this.steps);
    const loop = song.loopRegion;
    const delay = rate > 0 ? Math.round(frame.outputLatencyFrames / rate * 16 * bpm) : 0;
    const position = Number(frame.positionTicks) + advance;
    const loopStart = loop?.enabled ? loop.startTick : 0;
    const length = loop?.enabled ? loop.endTick - loop.startTick : 0;
    // Keep the seek floor on the unwrapped timeline: the engine can wrap while
    // audio immediately before the seek would otherwise still be on screen.
    const unwrapped = position + this.wraps * length - delay;
    const floor = Math.max(loopStart, this.start);
    const heard = unwrapped < floor ? floor : heardSongTick(position, delay, loop, this.wraps > 0);
    const tick = this.index.locate(heard, this.result);
    if (tick === null) return null;
    this.result.tick = tick;
    this.result.elapsed = unwrapped < floor ? -1
      : Math.min(this.result.elapsed, heard - loopStart, unwrapped - floor);
    return this.result;
  }
}
