import type { ButtonHTMLAttributes, PointerEvent } from "react";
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
  const drag = useBlockDrag<Press>(JSON.stringify([sound.stamp, sound.bpm, view, width, busy]));
  const preview = drag.draft?.state.drag?.preview;
  const picture = preview?.type === "triggers"
    ? { ...sound, slices: sound.slices.map((s, i) => ({ ...s, trigger: preview.frames[i] })) } : sound;

  function handlers(slice: SliceBlock): ButtonHTMLAttributes<HTMLButtonElement> {
    const state = { ...blockState(sound), selected: slice.id };
    const join = () => act({ type: "join" }, slice.id);
    return {
      onPointerDown(e) {
        if (busy || e.button !== 0 || !e.isPrimary || drag.current()) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        const pointer = e.pointerId;
        const scale = (view.end - view.start) / e.currentTarget.parentElement!.getBoundingClientRect().width;
        drag.update({ pointer, x: e.clientX, y: e.clientY, scale, moved: false,
          state: reduceBlocks(state, { type: "begin", field: "trigger", pointer }).state });
      },
      onPointerMove(e) {
        const press = drag.current();
        if (press?.pointer === e.pointerId) drag.update(move(press, e));
      },
      onPointerUp(e) {
        const press = drag.finish(e.pointerId);
        if (!press || press.state.selected !== slice.id) return;
        const last = move(press, e);
        if (!last.moved) return join();
        const change = reduceBlocks(last.state, { type: "end", pointer: e.pointerId }).commands[0]?.change;
        if (change?.type === "triggers") {
          const index = press.state.sound.slices.findIndex(s => s.id === slice.id);
          act({ type: "timing", frame: change.frames[index] }, slice.id);
        }
      },
      onPointerCancel: e => drag.finish(e.pointerId),
      onLostPointerCapture: e => drag.finish(e.pointerId),
      // Physical clicks were settled at pointerup. Only keyboard or assistive activation remains.
      onClick: e => { if (!e.detail && !drag.current()) join(); },
      onKeyDown(e) {
        const key: BlockGesture = { type: "key", focus: "flag", key: e.key,
          shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, repeat: e.repeat };
        if (!reduceBlocks(state, key).handled) return;
        e.preventDefault();
        e.stopPropagation();
        if (!drag.current()) act(key, slice.id);
      },
    };
  }
  return { picture, held: drag.draft?.state.selected, handlers };
}
