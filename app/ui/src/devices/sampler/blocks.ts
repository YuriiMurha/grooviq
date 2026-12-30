import type { HistoryHead, SamplerHit } from "../../api/generated/contract";
import { roundHalfAway } from "../controls/paramDrag";
import { audibleStart, knifeFrame } from "./blockView";

// Slice IDs are opaque. A recut can change both the index and its relation to the MIDI key.
type Playback = { mode: "slices" | "whole" } | { mode: "one"; id: string };
export type Control = "cents" | "gain" | "fadeOut";
type Switch = "muted" | "reverse";
type DragField = Control | "trigger" | "start" | "end";
type Snap = { altKey?: boolean; snapFrames?: number };

interface Settings {
  id: string;
  cents: number;
  gain: number;
  fadeOut: number;
  reverse: boolean;
  muted: boolean;
}

export interface SliceBlock extends Settings {
  key: number;
  /** A source cut and its displayed trigger, both measured in frames. */
  start: number;
  trigger: number;
}

export interface BlockSound {
  stamp: string;
  frames: number;
  rate: number;
  bpm: number;
  trim: { start: number; end: number };
  playback: Playback;
  slices: readonly SliceBlock[];
}

/** Editor intentions. The engine owns validation, assignment of new keys and Undo. */
export type BlockChange =
  | { type: "settings"; values: Settings[] }
  | { type: "triggers"; frames: number[] }
  | { type: "trim"; start: number; end: number }
  | { type: "playback"; playback: Playback }
  | { type: "recut"; starts: number[]; playback?: Playback };

export interface BlockState {
  sound: BlockSound;
  selected: string | null;
  all: boolean;
  drag: { pointer: number; field: DragField; preview: BlockChange | null } | null;
}

type KeyGesture = {
  type: "key";
  focus: "slice" | "flag";
  key: string;
  code?: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  frames?: number;
};

export type BlockGesture =
  | { type: "sync"; sound: BlockSound }
  | { type: "select"; id: string }
  | { type: "all"; enabled: boolean }
  | { type: "playback"; mode: Playback["mode"] }
  | { type: "adjust"; field: Control; delta: number }
  | { type: "toggle"; field: Switch }
  | { type: "begin"; pointer: number; field: DragField }
  | ({ type: "move"; pointer: number; delta: number } & Snap)
  | { type: "end" | "cancel"; pointer: number }
  | { type: "cut"; frame: number }
  | ({ type: "knife"; time: number } & Snap)
  | { type: "timing"; frame: number }
  | { type: "tighten" }
  | { type: "whole" }
  | { type: "join"; replacement?: string }
  | { type: "grid"; division: 4 | 8 | 16; replacement?: string }
  | { type: "hits"; starts: readonly number[]; replacement?: string }
  | KeyGesture;

export interface BlockResult {
  state: BlockState;
  commands: { stamp: string; change: BlockChange }[];
  handled: boolean;
  blocked?: "one" | "capacity" | "boundaries";
  assignment?: { starts: readonly number[]; choices: SliceBlock[]; preferred: string };
}

export const MAX_GAIN = Math.fround(10 ** Math.fround(6 / 20));
const MAX_SLICES = 64;
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));

export const sliceNumber = (slice: SliceBlock) => slice.key - 60 + 1;

export function hitStarts(hits: readonly SamplerHit[], amount: number) {
  const strongest = hits.filter(h => h.frame > 0).sort((a, b) => b.strength - a.strength || a.frame - b.frame);
  return [0, ...strongest.slice(0, amount).map(h => h.frame).sort((a, b) => a - b)];
}

/** The block a MIDI key addresses. Whole plays the continuous sound. */
export function sliceForKey({ slices, playback }: BlockSound, key: number): SliceBlock | undefined {
  if (playback.mode === "whole") return undefined;
  return slices.find(s => playback.mode === "one" ? s.id === playback.id : s.key === key);
}

export function sliceUndo(head: HistoryHead | null, channel: number, token: string | null) {
  return head?.channel === channel && head.token === token ? head : null;
}

export function blockState(sound: BlockSound): BlockState {
  const selected = sound.playback.mode === "one" ? sound.playback.id : sound.slices[0]?.id ?? null;
  return { sound, selected, all: false, drag: null };
}

function result(state: BlockState, change?: BlockChange | null): BlockResult {
  return { state, handled: true, commands: change ? [{ stamp: state.sound.stamp, change }] : [] };
}

const pass = (state: BlockState): BlockResult => ({ state, commands: [], handled: false });

function settings(slice: SliceBlock): Settings {
  const { id, cents, gain, fadeOut, reverse, muted } = slice;
  return { id, cents, gain, fadeOut, reverse, muted };
}

function toggle(state: BlockState, index: number, field: Switch): BlockResult {
  const selected = state.sound.slices[index];
  const targets = state.all ? state.sound.slices : [selected];
  const values = targets.map(slice => ({ ...settings(slice), [field]: !selected[field] }));
  return result(state, { type: "settings", values });
}

function adjust(state: BlockState, index: number, field: Control, delta: number): BlockChange | null {
  const { slices, frames } = state.sound;
  if (!Number.isFinite(delta)) return null;
  let amount = field === "gain" ? delta : roundHalfAway(delta);
  const values: Settings[] = [];
  // Intersect the permitted deltas before moving anything. Independently
  // clamping the slices would flatten the differences between them.
  for (const [i, slice] of slices.entries()) {
    if (!state.all && i !== index) continue;
    const min = field === "cents" ? -1200 : 0;
    const length = (slices[i + 1]?.start ?? frames) - slice.start;
    const max = field === "cents" ? 1200 : field === "gain" ? MAX_GAIN : length;
    amount = clamp(amount, min - slice[field], max - slice[field]);
    values.push(settings(slice));
  }
  if (!amount) return null;
  let changed = false;
  for (const value of values) {
    const next = field === "gain" ? Math.fround(value.gain + amount) : value[field] + amount;
    if (next !== value[field]) changed = true;
    value[field] = next;
  }
  return changed ? { type: "settings", values } : null;
}

type ShapeMove = { y: number; scale: number; delta: number; fine?: boolean; base?: number; travel?: number };

export function shapeMove(last: ShapeMove, y: number, shift: boolean, level: boolean): ShapeMove {
  const dy = last.y - y;
  if (last.fine === undefined && Math.abs(dy) < 4) return last;
  const fine = shift && !level;
  const base = fine === last.fine ? last.base! : last.delta;
  const travel = (fine === last.fine ? last.travel! : 0) + dy * last.scale * (fine ? 0.1 : 1);
  const delta = base + (level ? Math.round(travel * 100) / 100 : fine ? Math.round(travel) : Math.round(travel / 100) * 100);
  return { y, scale: last.scale, fine, base, travel, delta };
}

export function previewShape(sound: BlockSound, selected: string, all: boolean, gesture: BlockGesture): BlockSound {
  const { commands } = reduceBlocks({ ...blockState(sound), selected, all }, gesture);
  const change = commands[0]?.change;
  if (change?.type === "triggers") {
    return { ...sound, slices: sound.slices.map((s, i) => s.trigger === change.frames[i] ? s : { ...s, trigger: change.frames[i] }) };
  }
  if (change?.type !== "settings") return sound;
  const values = new Map(change.values.map(v => [v.id, v]));
  return { ...sound, slices: sound.slices.map(s => values.has(s.id) ? { ...s, ...values.get(s.id) } : s) };
}

const sixteenth = (sound: BlockSound) => sound.rate * 15 / sound.bpm;
export const flagStep = (sound: BlockSound, fine = false) => Math.round(fine ? sound.rate / 1000 : sixteenth(sound));

/** SliceMap::recut joins discarded boundaries first. Only exact survivors
 * keep their key and offset. Native owns assignment of unused keys. */
export function predictRecut(sound: BlockSound, starts: readonly number[]) {
  const saved = new Map(sound.slices.map(s => [s.start, s]));
  let left = sound.slices[0];
  const plan = starts.map(start => {
    const survivor = saved.get(start);
    if (survivor) left = survivor;
    return { start, trigger: left.trigger + (start - left.start), key: survivor?.key, hidden: false };
  });
  let boundary = sound.frames, limit = boundary;
  for (let i = plan.length - 1; i >= 0; i--) {
    const row = plan[i];
    if (row.key !== undefined) boundary = row.trigger;
    else {
      // Do not propose a new hit that would only fit by squeezing it
      // against a surviving flag. Preserve the native clamp for prediction.
      row.hidden = row.trigger >= boundary;
      row.trigger = Math.min(row.trigger, limit - 1);
    }
    limit = row.trigger;
  }
  return plan;
}

export const replacementStarts = (sound: BlockSound, starts: readonly number[]) =>
  predictRecut(sound, starts).filter(row => !row.hidden).map(row => row.start);

export function gridPlan(sound: BlockSound, division: 4 | 8 | 16) {
  const spacing = sixteenth(sound) * (16 / division);
  const proposed = [0];
  for (let i = 1; spacing >= 1 && i * spacing < sound.frames; i++) {
    const at = Math.round(i * spacing);
    if (at < sound.frames) proposed.push(at);
  }
  const starts = replacementStarts(sound, proposed), count = starts.length;
  const hint = count > MAX_SLICES ? "This grid would exceed 64 slices." : count > 1 ? undefined :
    proposed.length === 1 ? "Too short for this grid." : "No grid line falls on sound.";
  return { starts, count, hint };
}

export function snapFrame(sound: BlockSound, frame: number, { altKey, snapFrames = 0 }: Snap) {
  const step = sixteenth(sound);
  const nearest = Math.round(Math.round(frame / step) * step);
  return !altKey && Math.abs(nearest - frame) <= snapFrames ? nearest : Math.round(frame);
}

/** Match Off timing in the project. A tie goes to the earlier slice. */
export function tighten(sound: BlockSound) {
  const frames = sound.slices.map(s => s.trigger);
  const targets = frames.map(at => snapFrame(sound, at, { snapFrames: Infinity }));
  const closest = new Map<number, number>();
  for (let i = 1; i < frames.length; i++) {
    const target = targets[i], other = closest.get(target);
    if (other === undefined || Math.abs(target - frames[i]) < Math.abs(target - frames[other])) closest.set(target, i);
  }
  for (const [target, i] of closest) {
    if (target > frames[i - 1] && target < (frames[i + 1] ?? sound.frames)) frames[i] = target;
  }
  const skipped = sound.slices.filter((_, i) => frames[i] !== targets[i]).map(s => s.id);
  const changed = frames.filter((at, i) => at !== sound.slices[i].trigger);
  return { frames, skipped, changed };
}

function move(state: BlockState, index: number, field: DragField, delta: number, snap: Snap): BlockChange | null {
  if (!Number.isFinite(delta) || !delta) return null;
  const { sound } = state;
  const { slices, trim, frames } = sound;
  if (field === "trigger") {
    if (index <= 0) return null;
    const original = slices[index].trigger;
    const target = snapFrame(sound, original + delta, snap);
    const frame = clamp(target, slices[index - 1].trigger + 1, (slices[index + 1]?.trigger ?? frames) - 1);
    if (frame === original) return null;
    return { type: "triggers", frames: slices.map((s, i) => i === index ? frame : s.trigger) };
  }
  if (field === "start" || field === "end") {
    const target = trim[field] + roundHalfAway(delta);
    const value = field === "start" ? clamp(target, 0, trim.end - 1) : clamp(target, trim.start + 1, frames);
    return value === trim[field] ? null : { type: "trim", ...trim, [field]: value };
  }
  return adjust(state, index, field, delta);
}

function recut(
  state: BlockState,
  starts: readonly number[],
  { allowWhole, replacement }: { allowWhole?: boolean; replacement?: string } = {},
): BlockResult {
  const { frames, slices, playback } = state.sound;
  if (starts.length > MAX_SLICES) return { ...result(state), blocked: "capacity" };
  if ((!allowWhole && starts.length < 2) || starts[0] !== 0 ||
      starts.some((s, i) => !Number.isSafeInteger(s) || s >= frames || (i > 0 && s <= starts[i - 1]))) {
    return { ...result(state), blocked: "boundaries" };
  }
  if (starts.length === slices.length && starts.every((s, i) => s === slices[i].start)) return result(state);
  if (playback.mode === "one" && starts.length > 1) {
    const choices = slices.filter(s => starts.includes(s.start));
    if (!choices.some(s => s.id === playback.id)) {
      if (!replacement || !choices.some(s => s.id === replacement)) {
        const lost = slices.find(s => s.id === playback.id);
        const preferred = choices.filter(s => lost && s.start < lost.start).at(-1) ?? choices[0];
        return { ...result(state), blocked: "one", assignment: { starts, choices, preferred: preferred.id } };
      }
      return result(state, { type: "recut", starts: [...starts], playback: { mode: "one", id: replacement } });
    }
  }
  return result(state, { type: "recut", starts: [...starts] });
}

function keyboard(state: BlockState, index: number, event: KeyGesture): BlockResult {
  const { key, focus, shiftKey } = event;
  if (event.ctrlKey || event.metaKey) return pass(state);
  if (event.altKey) {
    if (focus !== "slice") return pass(state);
    // Option can change the typed character on macOS. Match the physical key first.
    const code = event.code || "Key" + key.toUpperCase();
    if (code !== "KeyR" && code !== "KeyM") return pass(state);
    return event.repeat ? result(state) : toggle(state, index, code === "KeyR" ? "reverse" : "muted");
  }
  const direction = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
  if (focus === "flag") {
    if (key === "Delete") return event.repeat ? result(state) : reduceBlocks(state, { type: "join" });
    if (!direction) return pass(state);
    return result(state, move(state, index, "trigger", direction * (event.frames ?? flagStep(state.sound, shiftKey)), {}));
  }
  if (direction) {
    const adjacent = state.sound.slices[index + direction];
    return result(adjacent ? { ...state, selected: adjacent.id } : state);
  }
  if (key !== "ArrowUp" && key !== "ArrowDown") return pass(state);
  return result(state, adjust(state, index, "cents", (key === "ArrowUp" ? 1 : -1) * (shiftKey ? 10 : 100)));
}

/** The accepted sound stays immutable until sync. Every drag delta is measured
 * from pointer-down, so reversing a drag restores even a previously limited group. */
export function reduceBlocks(state: BlockState, gesture: BlockGesture): BlockResult {
  const { sound, selected, drag } = state;
  const { slices } = sound;
  if (gesture.type === "sync") {
    const next = blockState(gesture.sound);
    if (gesture.sound.slices.some(s => s.id === selected)) next.selected = selected;
    return result({ ...next, all: state.all, drag: sound.stamp === gesture.sound.stamp ? drag : null });
  }
  const index = slices.findIndex(s => s.id === selected);
  if (drag) {
    if (gesture.type === "key" && gesture.key === "Escape") return result({ ...state, drag: null });
    if (!("pointer" in gesture) || gesture.pointer !== drag.pointer) return pass(state);
    if (gesture.type === "move") {
      const preview = move(state, index, drag.field, gesture.delta, gesture);
      return result({ ...state, drag: { ...drag, preview } });
    }
    if (gesture.type === "end" || gesture.type === "cancel") {
      return result({ ...state, drag: null }, gesture.type === "end" ? drag.preview : null);
    }
    return pass(state);
  }
  if (gesture.type === "select") {
    return slices.some(s => s.id === gesture.id) ? result({ ...state, selected: gesture.id }) : pass(state);
  }
  if (index < 0) return pass(state);
  switch (gesture.type) {
    case "all":
      return result({ ...state, all: gesture.enabled });
    case "playback": {
      if (slices.length < 2 && gesture.mode !== "whole") return result(state);
      const playback: Playback = gesture.mode === "one" ? { mode: "one", id: slices[index].id } : { mode: gesture.mode };
      const same = playback.mode === "one"
        ? sound.playback.mode === "one" && sound.playback.id === playback.id
        : sound.playback.mode === playback.mode;
      return result(state, same ? null : { type: "playback", playback });
    }
    case "adjust":
      return result(state, adjust(state, index, gesture.field, gesture.delta));
    case "toggle":
      return toggle(state, index, gesture.field);
    case "begin":
      if (gesture.field === "trigger" && index === 0) return pass(state);
      return result({ ...state, drag: { pointer: gesture.pointer, field: gesture.field, preview: null } });
    case "key":
      return keyboard(state, index, gesture);
    case "timing":
      return result(state, move(state, index, "trigger", gesture.frame - slices[index].trigger, {}));
    case "tighten": {
      const { frames, changed } = tighten(sound);
      return result(state, changed.length ? { type: "triggers", frames } : null);
    }
    case "knife":
    case "cut": {
      const at = gesture.type === "knife" ? knifeFrame(sound, snapFrame(sound, gesture.time, gesture)) : gesture.frame;
      if (!Number.isSafeInteger(at) || at <= 0 || at >= sound.frames ||
        (gesture.type === "cut" && !audibleStart(sound, at)) || slices.some(s => s.start === at)) return result(state);
      return recut(state, [...slices.map(s => s.start), at].sort((a, b) => a - b));
    }
    case "join":
      if (index === 0) return result(state);
      return recut(state, slices.filter(s => s.id !== selected).map(s => s.start), {
        allowWhole: true, replacement: gesture.replacement,
      });
    case "whole":
      return recut(state, [0], { allowWhole: true });
    case "hits":
      return recut(state, replacementStarts(sound, gesture.starts), gesture);
    case "grid":
      return recut(state, gridPlan(sound, gesture.division).starts, gesture);
    default:
      return pass(state);
  }
}
