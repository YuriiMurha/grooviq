import { trackPendingInput } from "./pending";
import type { PatternStamp } from "../api/patterns";
import type { NotesAck } from "../api/notes";
import type { BarrierResult, NotesCommand } from "../roll/commitQueue";

/** The open piano roll, as undo and redo see it. */
export interface RollHistory {
  /** Runs the command in the roll's commit queue, after its edits in flight; the roll fetches
   * its notes again afterwards. */
  run(command: NotesCommand): void;
  barrier?<Result>(command: (still: () => boolean) => Promise<Result>, activeDrag: () => boolean,
    accepted?: (value: Result) => boolean): Promise<BarrierResult<Result>>;
  detachBarriers?: () => void;
  invalidateHistory?: (stamp: PatternStamp) => void;
}

let roll: RollHistory | null = null;
type PointerPress = { origin: EventTarget | null; dragTarget: EventTarget | null; onUndo: boolean };
/** Pointers held down anywhere in the window: a drag is under way. */
const pressed = new Map<number, PointerPress>();

const detach = new Set<() => void>();
export function releaseDetachedDrags() {
  for (const release of detach) release();
}

/** The piano roll registers itself while it is mounted; returns the unregister. */
export function setRollHistory(r: RollHistory): () => void {
  if (roll !== r) roll?.detachBarriers?.();
  roll = r;
  return () => {
    r.detachBarriers?.();
    if (roll === r) roll = null;
  };
}

/** Follows the pointers held down in `win` (a drag on the roll, the velocity lane, a knob, the
 * step grid); returns the stop. Losing the window lets go of them all. */
export function trackDrags(win: Pick<Window, "addEventListener" | "removeEventListener">): () => void {
  let nativeDrag: { source: EventTarget; pointerId: number; press: PointerPress } | null = null;
  const down = (e: PointerEvent) => {
    remove(e.pointerId);
    pressed.set(e.pointerId, {
      origin: e.target,
      dragTarget: e.isPrimary && e.pointerType === "mouse" && e.button === 0 ? e.target : null,
      onUndo: typeof Element !== "undefined" && e.target instanceof Element && !!e.target.closest(".undo-line"),
    });
  };
  // A press that began on Undo must not disable its own click.
  const move = (e: PointerEvent) => {
    const press = pressed.get(e.pointerId);
    if (press && !press.onUndo && e.buttons) trackPendingInput(press, true);
  };
  const remove = (id: number) => {
    const press = pressed.get(id);
    if (press) trackPendingInput(press, false);
    pressed.delete(id);
  };
  const up = (e: PointerEvent) => {
    // A native drag may cancel its pointer stream at dragstart. It still owns the press until dragend.
    if (e.type === "pointercancel" && nativeDrag?.pointerId === e.pointerId &&
        pressed.get(e.pointerId) === nativeDrag.press) return;
    remove(e.pointerId);
  };
  const retireNativeDrag = () => {
    if (!nativeDrag) return;
    const { source, pointerId, press } = nativeDrag;
    nativeDrag = null;
    source.removeEventListener("dragend", dragEnd);
    if (pressed.get(pointerId) === press) remove(pointerId);
  };
  const dragEnd = (e: Event) => {
    if (e.isTrusted && nativeDrag?.source === e.target) retireNativeDrag();
  };
  const dragStart = (e: DragEvent) => {
    const source = e.target;
    if (!e.isTrusted || e.defaultPrevented || !source) return;
    for (const [pointerId, press] of pressed) {
      const target = press.dragTarget;
      if (target !== source && !(target && source instanceof Node && target instanceof Node && source.contains(target))) continue;
      retireNativeDrag();
      nativeDrag = { source, pointerId, press };
      // WebKit can deliver dragend without a pointer terminal event. Listen on the
      // source itself so retiring its editor does not rely on bubbling to window.
      source.addEventListener("dragend", dragEnd);
      break;
    }
  };
  const release = () => {
    for (const [id, press] of pressed) {
      const node = press.origin;
      if (!node || !("isConnected" in node) || node.isConnected) continue;
      if (nativeDrag?.press === press) retireNativeDrag();
      else remove(id);
    }
  };
  detach.add(release);
  const clear = () => { retireNativeDrag(); for (const id of pressed.keys()) remove(id); };
  win.addEventListener("pointerdown", down, true);
  win.addEventListener("pointermove", move, true);
  win.addEventListener("pointerup", up, true);
  win.addEventListener("pointercancel", up, true);
  win.addEventListener("dragstart", dragStart);
  win.addEventListener("blur", clear);
  return () => {
    detach.delete(release);
    win.removeEventListener("pointerdown", down, true);
    win.removeEventListener("pointermove", move, true);
    win.removeEventListener("pointerup", up, true);
    win.removeEventListener("pointercancel", up, true);
    win.removeEventListener("dragstart", dragStart);
    win.removeEventListener("blur", clear);
    clear();
  };
}

/** Undoes or redoes a note change, unless a drag is under way (ignored: returns false).
 * `command` runs it in the project's queue, behind the step edits sent before it. With the
 * piano roll open it first waits its turn in the roll's queue, so it never overtakes a note edit
 * either, and the roll keeps the view and fetches the notes after. With the roll closed `adopt`
 * keeps the view; `fail` shows a refusal. */
export function stepNotesHistory(
  command: NotesCommand,
  adopt: (ack: NotesAck) => void,
  fail: (e: unknown) => void,
): boolean {
  if (pressed.size > 0) return false;
  if (roll) {
    roll.run(command);
  } else {
    command().then((ack) => ack && adopt(ack), fail);
  }
  return true;
}

export const historyDragActive = () => pressed.size > 0;
/** Caller settles shared edit sources before this barrier; never flush from its callback. */
export async function withRollHistoryBarrier<Result>(command: (still: () => boolean) => Promise<Result>,
  current: () => boolean, accepted: (value: Result) => boolean = () => true): Promise<BarrierResult<Result>> {
  if (!current()) return { status: "cancelled", reason: "stale" };
  if (historyDragActive()) return { status: "cancelled", reason: "blocked" };
  const opened = roll;
  if (opened) {
    if (!opened.barrier) return { status: "cancelled", reason: "stale" };
    const result = await opened.barrier((still) => {
      if (!current()) throw new Error("The project changed before history reached its turn.");
      return command(() => still() && current());
    }, historyDragActive, accepted);
    return current() ? result : { status: "cancelled", reason: "stale" };
  }
  // A press blocks a new send, but cannot invalidate a step already applied.
  const still = () => current() && roll === opened;
  try {
    if (!still()) return { status: "cancelled", reason: "stale" };
    const value = await command(still);
    return current() ? { status: "completed", value } : { status: "cancelled", reason: "stale" };
  } catch (error) { return { status: "cancelled", reason: "failed", error }; }
}

/** Only the currently registered roll can consume the exact native effect target. */
export function invalidateRollHistory(stamp: PatternStamp) { roll?.invalidateHistory?.(stamp); }
