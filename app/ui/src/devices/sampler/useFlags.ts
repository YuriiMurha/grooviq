import { useCallback, type ButtonHTMLAttributes, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { useLatest } from "../controls/gesture";
import { blockState, reduceBlocks, type BlockGesture, type BlockSound, type BlockState, type SliceBlock } from "./blocks";
import type { FrameRange } from "./blockView";
import { useBlockDrag } from "./useBlockDrag";

type Press = { pointer: number; x: number; y: number; scale: number; moved: boolean; state: BlockState };

function move(press: Press, event: PointerEvent): Press {
  const dx = event.clientX - press.x;
  if (!press.moved && Math.hypot(dx, event.clientY - press.y) < 4) return press;
  const { state } = reduceBlocks(press.state, { type: "move", pointer: press.pointer, delta: dx * press.scale,
    snapFrames: 6 * press.scale, altKey: event.altKey });
  return { ...press, state, moved: true };
}

export function useFlags(sound: BlockSound, view: FrameRange, width: number, busy: boolean,
  act: (gesture: BlockGesture, selected: string) => void) {
  const { current, update, finish, draft } = useBlockDrag<Press>(JSON.stringify([sound.stamp, sound.bpm, view, width, busy]));
  const submit = useLatest(act);
  const preview = draft?.state.drag?.preview;
  const picture = preview?.type === "triggers"
    ? { ...sound, slices: sound.slices.map((s, i) => s.trigger === preview.frames[i] ? s : { ...s, trigger: preview.frames[i] }) } : sound;

  const handlers = useCallback((slice: SliceBlock): ButtonHTMLAttributes<HTMLButtonElement> => {
    const state = { ...blockState(sound), selected: slice.id };
    const join = () => submit.current({ type: "join" }, slice.id);
    return {
      onPointerDown(e) {
        if (busy || e.button !== 0 || !e.isPrimary || current()) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        const pointer = e.pointerId;
        const scale = (view.end - view.start) / e.currentTarget.parentElement!.getBoundingClientRect().width;
        update({ pointer, x: e.clientX, y: e.clientY, scale, moved: false,
          state: reduceBlocks(state, { type: "begin", field: "trigger", pointer }).state });
      },
      onPointerMove(e) {
        const press = current();
        if (press?.pointer !== e.pointerId) return;
        const next = move(press, e);
        const a = press.state.drag?.preview, b = next.state.drag?.preview;
        if (press.moved === next.moved && (a === b ||
          (a?.type === "triggers" && b?.type === "triggers" && a.frames.every((v, i) => v === b.frames[i])))) return;
        // Keep the flag, its two neighbours and the canvas in the same input frame.
        flushSync(() => update(next));
      },
      onPointerUp(e) {
        const press = finish(e.pointerId);
        if (!press || press.state.selected !== slice.id) return;
        const last = move(press, e);
        if (!last.moved) return join();
        const change = reduceBlocks(last.state, { type: "end", pointer: e.pointerId }).commands[0]?.change;
        if (change?.type === "triggers") {
          const index = press.state.sound.slices.findIndex(s => s.id === slice.id);
          submit.current({ type: "timing", frame: change.frames[index] }, slice.id);
        }
      },
      onPointerCancel: e => finish(e.pointerId),
      onLostPointerCapture: e => finish(e.pointerId),
      // Physical clicks were settled at pointerup. Only keyboard or assistive activation remains.
      onClick: e => { if (!e.detail && !current()) join(); },
      onKeyDown(e) {
        const key: BlockGesture = { type: "key", focus: "flag", key: e.key,
          shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, repeat: e.repeat };
        if (!reduceBlocks(state, key).handled) return;
        e.preventDefault();
        e.stopPropagation();
        if (!current()) submit.current(key, slice.id);
      },
    };
  }, [sound, view, busy, current, update, finish, submit]);
  return { picture, held: draft?.state.selected, handlers };
}
