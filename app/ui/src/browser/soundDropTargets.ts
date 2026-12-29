import type { ArrangementReply, ArrangementStamp } from "../api/arrangement";
import type { PatternStamp } from "../api/patterns";
import type { Point } from "../playlist/geometry";

type Step = { kind: "hit"; pattern: PatternStamp; step: number } | { kind: "append" };
type Clip = { kind: "clip"; stamp: ArrangementStamp; track: number; startTick: number };
type Hit<T> = Readonly<{ layout: number; destination: T }> | null;
type Reader<T> = (client: Point) => Hit<T>;
type PlaylistTarget = {
  hit: Reader<Clip>;
  preview: (hit: Hit<Clip>, name: string, seconds?: number) => { trackName: string; reason?: never } | { reason: string; trackName?: never } | undefined;
  generation: () => number | undefined;
  placed: (stamp: ArrangementStamp, clip: number, requestedTrack: number) => void;
};

// Each mounted canvas owns a fresh sequence. Compare geometry at pointer time,
// including scroll that moved the canvas without any React render.
let nextLayout = 0;
export function createDropLayout() {
  let previous: readonly unknown[] | undefined;
  let version = 0;
  return (...geometry: readonly unknown[]) => {
    const last = previous;
    if (!last || last.length !== geometry.length || geometry.some((value, i) => value !== last[i])) {
      previous = geometry;
      version = ++nextLayout;
    }
    return version;
  };
}

type StepReader = (client: Point) => (Hit<Step> & { empty?: { channel: number; add: () => void } }) | null;
let step: StepReader | undefined;
let playlist: PlaylistTarget | undefined;

export function registerStepDrop(read: StepReader) {
  step = read;
  return () => { if (step === read) step = undefined; };
}

export function registerPlaylistDrop(target: PlaylistTarget) {
  playlist = target;
  return () => { if (playlist === target) playlist = undefined; };
}

export const hitStepGridDrop = (client: Point) => step?.(client) ?? null;
export const hitPlaylistSoundDrop = (client: Point) => playlist?.hit(client) ?? null;

export function previewPlaylistSoundDrop(hit: Hit<Step | Clip>, name = "", seconds?: number) {
  return playlist?.preview(hit?.destination.kind === "clip" ? { layout: hit.layout, destination: hit.destination } : null, name, seconds);
}

export function revealPlaylistSound(reply: Pick<ArrangementReply, "generation" | "revision" | "createdIds" | "status">, requestedTrack: number) {
  const clip = reply.createdIds.at(-1);
  if (reply.status === "applied" && clip !== undefined && playlist?.generation() === reply.generation) {
    playlist.placed(reply, clip, requestedTrack);
  }
}
