import { useSubmittedValue } from "./useSubmittedValue";
import { modifiedKey, useKeyAdjustment } from "../project/keyAdjustment";
import { isProjectReplacing, onProjectReplacing } from "../project/replacement";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

/** Pixels of vertical drag for the knob's whole range. */
const DRAG_RANGE_PX = 100;
/** Pixels a press must move before it counts as a drag. */
const DRAG_START_PX = 2;

const round2 = (n: number) => Math.round(n * 100) / 100;

interface Props {
  label: string;
  value: number;
  min: number;
  max: number;
  /** What one arrow key press changes. */
  step: number;
  /** What a double-click puts back. */
  defaultValue: number;
  /** The value as words, for the slider's `aria-valuetext`. */
  format: (value: number) => string;
  hint: string;
  onLive?: (value: number | null) => void;
  /** Called after movement, even back to the start; a drag's value stays shown
   * until the promise settles. */
  onCommit: (value: number) => Promise<unknown>;
}

/** A small rotary control: drag up or down (one edit, on release), arrow keys, Home and End, and
 * a double-click for the default. */
export function Knob({ label, value, min, max, step, defaultValue, format, hint, onLive, onCommit }: Props) {
  const [dragged, setDragged] = useState<number | null>(null);
  const [submitted, submit] = useSubmittedValue(value, onCommit);
  const drag = useRef<{
    pointer: number; y: number; start: number; value: number | null;
    cancel: () => void; detach: () => void;
  } | null>(null);
  const clamp = (n: number) => round2(Math.min(max, Math.max(min, n)));
  const shown = dragged ?? submitted;

  const preview = (value: number) => {
    setDragged(value);
    onLive?.(value);
    return true;
  };
  const cancel = () => {
    setDragged(null);
    onLive?.(null);
  };
  const commit = (next: number) => {
    // Undo or a delayed edit may have changed the stored value during the drag.
    submit(clamp(next));
    // End the preview after the edit, including a refusal or a return to the start.
    cancel();
  };

  const keys = useKeyAdjustment();
  useEffect(() => {
    const stop = () => {
      keys.cancel();
      drag.current?.cancel();
    };
    const off = onProjectReplacing(stop);
    return () => { off(); stop(); };
  }, [keys]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (drag.current) return;
    if (modifiedKey(e) || isProjectReplacing()) return;
    const current = keys.current(e.key, shown);
    const moves: Record<string, number> = {
      ArrowUp: current + step,
      ArrowRight: current + step,
      ArrowDown: current - step,
      ArrowLeft: current - step,
      PageUp: current + step * 4,
      PageDown: current - step * 4,
      Home: min,
      End: max,
    };
    const next = moves[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (clamp(next) === current) return;
    keys.input(e.key, e.repeat, clamp(next), () => ({
      alive: () => true,
      input: preview,
      commit,
      cancel,
    }));
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isProjectReplacing()) return;
    keys.finish();
    drag.current?.cancel();
    const abort = () => {
      const current = drag.current;
      if (!current) return;
      current.detach();
      if (current.value !== null) cancel();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      abort();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", abort);
    drag.current = {
      pointer: e.pointerId, y: e.clientY, start: shown, value: null, cancel: abort,
      detach: () => {
        drag.current = null;
        window.removeEventListener("keydown", escape, true);
        window.removeEventListener("blur", abort);
      },
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    const dy = d.y - e.clientY;
    if (d.value === null && Math.abs(dy) < DRAG_START_PX) return;
    const value = clamp(d.start + (dy / DRAG_RANGE_PX) * (max - min));
    if (value === (d.value ?? d.start)) return;
    d.value = value;
    preview(value);
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    d.detach();
    if (d.value !== null) commit(d.value);
  };
  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer === e.pointerId) drag.current.cancel();
  };

  const fraction = (shown - min) / (max - min);
  return (
    <div
      className="knob"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={shown}
      aria-valuetext={format(shown)}
      data-hint={hint}
      style={{ "--v": String(fraction) } as CSSProperties}
      onKeyDown={onKeyDown}
      onBlur={keys.finish}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onDoubleClick={() => { if (shown !== defaultValue) commit(defaultValue); }}
    />
  );
}
