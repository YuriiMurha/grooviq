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
  /** Called with a new value (clamped, two decimals) when it differs; a drag's value stays shown
   * until the promise settles. */
  onCommit: (value: number) => Promise<unknown>;
}

/** A small rotary control: drag up or down (one edit, on release), arrow keys, Home and End, and
 * a double-click for the default. */
export function Knob({ label, value, min, max, step, defaultValue, format, hint, onCommit }: Props) {
  const [dragged, setDragged] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState<{ value: number } | null>(null);
  const drag = useRef<{ y: number; start: number; moved: boolean } | null>(null);
  const clamp = (n: number) => round2(Math.min(max, Math.max(min, n)));
  const shown = dragged ?? submitted?.value ?? value;

  const commit = (next: number, start: number) => {
    setDragged(null);
    const v = clamp(next);
    if (v === start) return;
    // A reply can arrive during a newer gesture, even one at the same value.
    const request = { value: v };
    setSubmitted(request);
    void onCommit(v).finally(() => setSubmitted(current => current === request ? null : current));
  };

  const keys = useKeyAdjustment();
  useEffect(() => onProjectReplacing(() => {
    // The next project can reuse this row and its channel id.
    keys.cancel();
    drag.current = null;
    setDragged(null);
    setSubmitted(null);
  }), [keys]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && drag.current) {
      e.preventDefault();
      e.stopPropagation();
      drag.current = null;
      setDragged(null);
      return;
    }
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
      input: (v) => { setDragged(v); return true; },
      commit: (v) => commit(v, current),
      cancel: () => setDragged(null),
    }));
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isProjectReplacing()) return;
    keys.finish();
    e.currentTarget.focus({ preventScroll: true });
    drag.current = { y: e.clientY, start: shown, moved: false };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dy = d.y - e.clientY;
    if (!d.moved && Math.abs(dy) < DRAG_START_PX) return;
    d.moved = true;
    setDragged(clamp(d.start + (dy / DRAG_RANGE_PX) * (max - min)));
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved && dragged !== null) commit(dragged, d.start);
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
      onPointerCancel={() => {
        drag.current = null;
        setDragged(null);
      }}
      onDoubleClick={() => commit(defaultValue, shown)}
    />
  );
}
