import { useCallback, useLayoutEffect, useMemo, type ButtonHTMLAttributes, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { useLatest } from "../controls/gesture";
import { blockState, flagStep, reduceBlocks, snapFrame, type BlockGesture, type BlockSound, type SliceBlock } from "./blocks";
import { sourceIdentity, type FrameRange } from "./blockView";
import { useBlockDrag } from "./useBlockDrag";
import type { SliceIntent } from "./useCuts";

type PointerPress = { pointer: number; id: string; x: number; y: number; scale: number; origin: number; frame?: number };
type KeyPress = { pointer: -1; id: string; key: Extract<BlockGesture, { type: "key" }> };
type Press = PointerPress | KeyPress;

function move(sound: BlockSound, press: PointerPress, event: PointerEvent) {
  const dx = event.clientX - press.x;
  if (press.frame === undefined && Math.hypot(dx, event.clientY - press.y) < 4) return press;
  const frame = dx === 0 ? press.origin : snapFrame(sound, press.origin + dx * press.scale,
    { snapFrames: 6 * press.scale, altKey: event.altKey });
  return frame === press.frame ? press : { ...press, frame };
}

function timingPreview(sound: BlockSound, held: Press | null, released: SliceIntent | null) {
  if (held && released) sound = timingPreview(sound, null, released);
  const selected = held?.id ?? released?.selected;
  const gesture = !held ? released?.gesture : "key" in held ? held.key :
    held.frame === undefined ? null : { type: "timing" as const, frame: held.frame };
  if (!selected || !gesture || (gesture.type !== "timing" && !(gesture.type === "key" && gesture.focus === "flag"))) return sound;
  // A cut can insert a neighbour while the pointer is held. Only the ID
  // and desired time survive the edit, never a snapshot of all triggers.
  const change = reduceBlocks({ ...blockState(sound), selected }, gesture).commands[0]?.change;
  if (change?.type !== "triggers") return sound;
  return { ...sound, slices: sound.slices.map((s, i) => s.trigger === change.frames[i] ? s : { ...s, trigger: change.frames[i] }) };
}

export function useFlags(sound: BlockSound, view: FrameRange, width: number, busy: boolean,
  act: (gesture: BlockGesture, selected: string) => void, released: SliceIntent | null) {
  const { current, update, finish, draft } = useBlockDrag<Press>(JSON.stringify([sourceIdentity(sound.stamp), width, busy]));
  useLayoutEffect(() => {
    const press = current();
    if (press && !("key" in press)) finish();
  }, [view, current, finish]);
  const submit = useLatest(act);
  useLayoutEffect(() => {
    const held = current();
    if (held && !sound.slices.some(s => s.id === held.id)) finish();
  }, [sound.slices, current, finish]);
  const picture = useMemo(() => timingPreview(sound, draft, released), [sound, draft, released]);

  const handlers = useCallback((slice: SliceBlock): ButtonHTMLAttributes<HTMLButtonElement> => {
    const id = slice.id;
    const join = () => submit.current({ type: "join" }, id);
    return {
      onPointerDown(e) {
        if (busy || e.button !== 0 || !e.isPrimary || current()) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        const scale = (view.end - view.start) / e.currentTarget.parentElement!.getBoundingClientRect().width;
        update({ pointer: e.pointerId, id, x: e.clientX, y: e.clientY, scale, origin: slice.trigger });
      },
      onPointerMove(e) {
        const press = current();
        if (press?.pointer !== e.pointerId || "key" in press) return;
        const next = move(sound, press, e);
        if (next !== press) flushSync(() => update(next));
      },
      onPointerUp(e) {
        const press = finish(e.pointerId);
        if (!press || press.id !== id || "key" in press) return;
        const { frame } = move(sound, press, e);
        if (frame === undefined) join();
        else if (frame !== press.origin) submit.current({ type: "timing", frame }, id);
      },
      onPointerCancel: e => finish(e.pointerId),
      onLostPointerCapture: e => finish(e.pointerId),
      onClick: e => { if (!e.detail && !current()) join(); },
      onKeyDown(e) {
        if (e.key === "Enter" && e.repeat) { e.preventDefault(); return; }
        if (busy || e.altKey || e.ctrlKey || e.metaKey || !["ArrowLeft", "ArrowRight", "Delete"].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const held = current();
        if (e.key === "Delete") { if (!held && !e.repeat) join(); return; }
        if (held && (!("key" in held) || held.id !== id || held.key.key !== e.key)) return;
        if (!held && e.repeat) return;
        update({ pointer: -1, id, key: { type: "key", focus: "flag", key: e.key,
          frames: (held?.key.frames ?? 0) + flagStep(sound, e.shiftKey) } });
      },
      onKeyUp(e) {
        const held = current();
        if (!held || !("key" in held) || held.key.key !== e.key || held.id !== id) return;
        finish(-1);
        submit.current(held.key, id);
      },
      onBlur: () => finish(-1),
    };
  }, [sound, view, busy, current, update, finish, submit]);
  const follow = draft && "key" in draft ? draft.id : released?.gesture.type === "key" ? released.selected : null;
  return { picture, held: draft?.id, handlers, follow };
}
