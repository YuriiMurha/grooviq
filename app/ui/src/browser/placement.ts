import type { ChannelView } from "../api/project";
import type { ArrangementStamp } from "../api/arrangement";
import type { PatternStamp } from "../api/patterns";
import { MAX_SONG_TICKS, type Point } from "../playlist/geometry";
import { crossedThreshold } from "../playlist/groupGesture";
import type { ProjectStamp } from "../project/context";

type Source = Readonly<{
  project: Readonly<ProjectStamp>;
  sound: Readonly<{ root: number; revision: number; id: string; name?: string }>;
}>;

type Pointer = Point & { readonly pointerId: number };

export type Swap = Readonly<{ kind: "swap"; channel: number; sampleRevision: string; name: string }>;

export function swapTarget(channel: ChannelView): Swap | null {
  return channel.kind === "sampler" && channel.sampleRevision
    ? { kind: "swap", channel: channel.id, sampleRevision: channel.sampleRevision, name: channel.name } : null;
}

export type Destination =
  | Swap
  | { readonly kind: "append"; readonly openSampler?: true }
  | { readonly kind: "hit"; readonly pattern: Readonly<PatternStamp>; readonly step: number }
  | { readonly kind: "clip"; readonly stamp: ArrangementStamp; readonly track: number; readonly startTick: number };

// The owner changes layout when geometry, scroll offsets or snap change.
// The layout number stays local. Only the stamped destination enters the edit.
export type DropHit = Readonly<{ layout: number; destination: Destination }> | null;
export type Placement = Source & { readonly destination: Destination };
export type Release =
  | { kind: "click" }
  | { kind: "cancelled" }
  | { kind: "moved" }
  | { kind: "place"; request: Placement };

export function copyDestination(target: Destination): Destination {
  switch (target.kind) {
    case "append": return { ...target };
    case "swap": return { ...target };
    case "hit": {
      const { generation, patternId, revision } = target.pattern;
      return { kind: "hit", pattern: { generation, patternId, revision }, step: target.step };
    }
    case "clip": {
      const { generation, revision } = target.stamp;
      return { kind: "clip", stamp: { generation, revision }, track: target.track, startTick: target.startTick };
    }
  }
}

function sameTarget(shown: Destination, current: Destination) {
  switch (shown.kind) {
    case "append": return current.kind === "append" && current.openSampler === shown.openSampler;
    case "swap": return current.kind === "swap" && shown.channel === current.channel &&
      shown.sampleRevision === current.sampleRevision;
    case "hit": return current.kind === "hit" && shown.step === current.step &&
      shown.pattern.generation === current.pattern.generation && shown.pattern.patternId === current.pattern.patternId;
    case "clip": return current.kind === "clip" && shown.track === current.track && shown.startTick === current.startTick &&
      shown.stamp.generation === current.stamp.generation;
  }
}

export function validDestination(target: Destination, generation: number) {
  switch (target.kind) {
    case "append": return true;
    case "swap": return Number.isSafeInteger(target.channel) && target.channel >= 0 && !!target.sampleRevision;
    case "hit": return target.pattern.generation === generation && Number.isSafeInteger(target.step) &&
      target.step >= 0 && target.step < 256;
    case "clip": return target.stamp.generation === generation && Number.isSafeInteger(target.track) && target.track >= 0 &&
      Number.isSafeInteger(target.startTick) && target.startTick >= 0 && target.startTick < MAX_SONG_TICKS;
  }
}

// One session per primary press. The capture owner supplies the current grant
// and project on each event, or null during replacement, removal or a modal.
export class PlacementDrag {
  private readonly origin: Pointer;
  private readonly source: Source;
  private moved = false;
  private closed = false;
  private shown: DropHit = null;

  constructor(pointer: Pointer, source: Source, private readonly resolveSwap: (swap: Swap) => Swap = swap => swap) {
    if (!Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) throw new RangeError("Invalid pointer origin");
    this.origin = { x: pointer.x, y: pointer.y, pointerId: pointer.pointerId };
    const { root, revision, id, name } = source.sound;
    const { generation, replacements } = source.project;
    this.source = { sound: { root, revision, id, name }, project: { generation, replacements } };
  }

  get dragging() { return this.moved && !this.closed; }
  get preview() { return this.shown && copyDestination(this.shown.destination); }

  blocksWaitingKey(key: string) {
    return this.dragging && (key === "Enter" || key === " ");
  }

  cancelRescan(root: number, revision: number) {
    const { sound } = this.source;
    if (!this.dragging || root !== sound.root || revision === sound.revision) return false;
    this.cancel();
    return true;
  }

  private current(pointer: Pointer, now: Source | null) {
    const { sound, project } = this.source;
    return Number.isFinite(pointer.x) && Number.isFinite(pointer.y) && now !== null &&
      now.project.generation === project.generation && now.project.replacements === project.replacements &&
      now.sound.root === sound.root && now.sound.revision === sound.revision && now.sound.id === sound.id;
  }

  move(pointer: Pointer, now: Source | null, hit: DropHit) {
    if (this.closed || pointer.pointerId !== this.origin.pointerId) return;
    if (!this.current(pointer, now)) return this.cancel();
    this.moved ||= crossedThreshold(this.origin, pointer);
    this.shown = this.moved && hit && Number.isSafeInteger(hit.layout) && validDestination(hit.destination, this.source.project.generation)
      ? { layout: hit.layout, destination: copyDestination(hit.destination) } : null;
  }

  cancel(pointerId = this.origin.pointerId) {
    if (pointerId !== this.origin.pointerId) return;
    this.closed = true;
    this.shown = null;
  }

  // Consume before giving the caller an edit. Even synchronous re-entry or a
  // second pointerup cannot replay it. Only a click may audition on release.
  release(pointer: Pointer, now: Source | null, hit: DropHit): Release | null {
    if (this.closed || pointer.pointerId !== this.origin.pointerId) return null;
    const shown = this.shown;
    this.cancel();
    if (!this.current(pointer, now)) return { kind: "cancelled" };
    if (!this.moved && !crossedThreshold(this.origin, pointer)) return { kind: "click" };
    if (!shown) return { kind: "cancelled" };
    const destination = shown.destination.kind === "swap" ? this.resolveSwap(shown.destination) : shown.destination;
    if (!hit || shown.layout !== hit.layout || !sameTarget(destination, hit.destination)) {
      return { kind: "moved" };
    }
    return { kind: "place", request: { ...this.source, destination } };
  }
}

type PanelStep = { owner: string; step: number; channel?: number };

export function allowPanelStep(down: PanelStep | null, up: PanelStep | null, added?: number) {
  return !!down && !!up && down.owner === up.owner && down.step === up.step && down.channel === up.channel &&
    (up.channel === undefined || up.channel === added);
}

const layers = ["drag", "menu", "find", "overlay", "placement", "row", "waiting"] as const;
type Layer = typeof layers[number];

// Screen C rule 3. Silencing is independent of closing the top layer.
// Keeping the waiting sound takes precedence over clearing the last layer.
export function placementEscape(state: Readonly<Record<Exclude<Layer, "placement"> | "preview", boolean> & { placement?: boolean }>) {
  const dismiss = layers.find(layer => state[layer] && !(layer === "waiting" && state.preview));
  return { stopPreview: state.preview, dismiss };
}

// A rack host can flush the latest choice before placing it. Clearing a pick
// cancels any unpublished notification, including on teardown.
export function settledWaiting<T>(publish: (sound: T | null) => void) {
  let pending: T | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    if (pending !== null) publish(pending);
    pending = null;
  }
  return {
    waiting(sound: T | null) {
      clearTimeout(timer);
      pending = sound;
      if (sound === null) publish(null);
      else timer = setTimeout(flush, 120);
    },
    flush,
  };
}
