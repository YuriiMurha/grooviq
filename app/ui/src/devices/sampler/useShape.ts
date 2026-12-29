import { useCallback, useLayoutEffect, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { useLatest, type ParamControl } from "../controls/gesture";
import { DEAD_GESTURE } from "../paramGestures";
import { previewShape, type BlockSound, type Control, type SliceBlock } from "./blocks";
import { sourceIdentity } from "./blockView";
import { useBlockDrag } from "./useBlockDrag";
import type { useCuts } from "./useCuts";

type Adjustment = {
  pointer: number; id: string; all: boolean; field: Control; delta: number;
  key?: string; owner?: object; drag?: { y: number; scale: number };
};

export function useShape(sound: BlockSound, selected: SliceBlock, cuts: ReturnType<typeof useCuts>,
  width: number, height: number, blocked: boolean) {
  const [all, setAll] = useState(false);
  const disabled = cuts.busy || blocked || sound.slices.length < 2;
  const { current, update, finish, draft } = useBlockDrag<Adjustment>(
    JSON.stringify([sourceIdentity(sound.stamp), width, height, disabled]));
  const act = useLatest(cuts.act);
  useLayoutEffect(() => {
    const held = current();
    if (held && !sound.slices.some(s => s.id === held.id)) finish();
  }, [sound.slices, current, finish]);
  const picture = useMemo(() => {
    if (draft) return previewShape(sound, draft.id, draft.all, { type: "adjust", field: draft.field, delta: draft.delta });
    const last = cuts.released;
    return last?.selected && last.gesture.type === "adjust"
      ? previewShape(sound, last.selected, !!last.all, last.gesture) : sound;
  }, [sound, draft, cuts.released]);

  const release = (pointer: number) => {
    const held = finish(pointer);
    if (held?.delta) void act.current({ type: "adjust", field: held.field, delta: held.delta }, held.id, held.all);
  };
  const down = useCallback((e: PointerEvent<HTMLButtonElement>, slice: SliceBlock, size: number) => {
    if (disabled || current() || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const level = (e.target as Element).closest("[data-level]");
    const scale = level ? 1 / (size - (size > 55 ? 20 : 14)) : 2400 / Math.max(24, height - size - 12);
    update({ pointer: e.pointerId, id: slice.id, all, field: level ? "gain" : "cents", delta: 0, drag: { y: e.clientY, scale } });
  }, [all, disabled, current, height, update]);
  const move = (e: PointerEvent) => {
    const held = current();
    if (!held?.drag || held.pointer !== e.pointerId) return;
    const dy = held.drag.y - e.clientY;
    if (!held.delta && Math.abs(dy) < 4) return;
    const raw = dy * held.drag.scale;
    const delta = held.field === "cents" ? e.shiftKey ? Math.round(raw / 10) : Math.round(raw / 100) * 100
      : Math.round(raw * 100) / 100;
    if (delta !== held.delta) flushSync(() => update({ ...held, delta }));
  };

  function key(e: KeyboardEvent) {
    if (disabled || e.ctrlKey || e.metaKey || e.defaultPrevented || (e.target as Element).closest('[role="slider"]')) return;
    const held = current();
    if (e.altKey && (e.code === "KeyR" || e.code === "KeyM")) {
      e.preventDefault();
      if (!held && !e.repeat) void act.current({ type: "toggle", field: e.code === "KeyR" ? "reverse" : "muted" }, selected.id, all);
    } else if (!e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (held ? held.key !== e.key : e.repeat) return;
      const delta = (held?.delta ?? 0) + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 100);
      update({ pointer: -1, key: e.key, id: selected.id, field: "cents", all, delta });
    }
  }

  function control(field: Control): ParamControl {
    const base = selected[field];
    return {
      set: value => { if (!disabled) void act.current({ type: "adjust", delta: value - base, field }, selected.id, all); },
      begin() {
        if (disabled || current()) return DEAD_GESTURE;
        const held = { pointer: -2, owner: {}, id: selected.id, field, all, delta: 0 };
        const alive = () => current()?.owner === held.owner;
        update(held);
        return {
          alive,
          input(value) {
            if (!alive()) return false;
            update({ ...held, delta: value - base });
            return true;
          },
          commit: () => { if (alive()) release(-2); },
          cancel: () => { if (alive()) finish(-2); },
        };
      },
    };
  }
  return { picture, down, held: !!draft, field: draft?.field, disabled, all, setAll, control, key,
    blur: () => finish(-1),
    keyUp: (e: KeyboardEvent) => { if (current()?.key === e.key) release(-1); },
    pointer: { onPointerMove: move, onPointerUp: (e: PointerEvent) => release(e.pointerId),
      onPointerCancel: (e: PointerEvent) => finish(e.pointerId), onLostPointerCapture: (e: PointerEvent) => finish(e.pointerId) } };
}
