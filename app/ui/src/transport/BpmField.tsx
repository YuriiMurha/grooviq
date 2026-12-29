import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { TempoCommit, type TempoCommands } from "./tempoCommit";
import { modifiedKey, useKeyAdjustment } from "../project/keyAdjustment";
import { registerGestureCancellation, registerProjectDraft } from "../project/pending";
import { isProjectReplacing, onProjectReplaced, onProjectReplacing } from "../project/replacement";
import { BPM_MAX, BPM_MIN } from "../api/project";

/** Pixels of dragging for one BPM; a wheel notch is about this many `deltaY` units. */
const DRAG_PX = 4;
const WHEEL_UNITS = 40;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number) => Math.min(BPM_MAX, Math.max(BPM_MIN, n));

interface Props {
  bpm: number;
  /** Called with a new tempo (clamped, two decimals) when it differs from `bpm`. */
  onCommit: TempoCommands["commit"];
  preview?: Pick<TempoCommands, "enqueue" | "live">;
}

/** The tempo: type it (Enter or leaving the field sets it, and Enter leaves it; Escape gives up),
 * scroll over it, drag it up or down, or use the arrow keys. Shift makes the steps 0.1. */
export function BpmField({ bpm, onCommit, preview }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  // What the tempo is meant to be right now: `bpm` lags a round trip behind drags and scrolls.
  const [shown, show] = useState<number | null>(null);
  const [tempo] = useState(() => new TempoCommit(bpm, show));
  const keys = useKeyAdjustment();
  const commands = { commit: onCommit, live: preview?.live ?? (async () => true), enqueue: preview?.enqueue };
  const draftRef = useRef<string | null>(null);
  const updateDraft = (value: string | null) => { draftRef.current = value; setDraft(value); };
  const drag = useRef<{ pointer: number; y: number; start: number; moved: boolean } | null>(null);
  const wheel = useRef(0);
  // Set when the field is left on purpose without keeping what was typed (Escape, a drag).
  const discard = useRef(false);

  useLayoutEffect(() => { tempo.observe(bpm); }, [tempo, bpm]);

  const send = (value: number) => {
    if (isProjectReplacing()) return;
    void tempo.finish();
    void tempo.send(round2(clamp(value)), onCommit);
  };

  const commitText = (text: string) => {
    updateDraft(null);
    const value = Number(text.trim().replace(",", "."));
    if (text.trim() === "" || !Number.isFinite(value)) return;
    send(value);
  };

  useLayoutEffect(() => registerProjectDraft(() => {
    drag.current = null;
    if (draftRef.current !== null) commitText(draftRef.current);
  }, () => {
    const text = draftRef.current?.trim();
    if (!text) return false;
    const value = Number(text.replace(",", "."));
    return Number.isFinite(value) && round2(clamp(value)) !== bpm;
  }));
  useEffect(() => {
    const cancel = () => {
      keys.cancel();
      tempo.cancel();
      drag.current = null;
      wheel.current = 0;
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A press that never became a drag must leave Escape to the focused overlay.
      if (tempo.moving || drag.current?.moved) {
        event.preventDefault();
        event.stopPropagation();
      }
      cancel();
    };
    const off = registerGestureCancellation(cancel);
    const stop = onProjectReplacing(cancel);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      off();
      stop();
      cancel();
    };
  }, [keys, tempo]);
  useEffect(() => onProjectReplaced(() => {
    tempo.reset(bpm);
    updateDraft(null);
    drag.current = null;
    wheel.current = 0;
  }), [bpm, tempo]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (modifiedKey(e)) return;
    const step = e.shiftKey ? 0.1 : 1;
    if (e.key === "Enter") {
      commitText(e.currentTarget.value);
      // Done: leave the field, so Space is play/stop again. What was typed is already sent.
      discard.current = true;
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      discard.current = true;
      updateDraft(null);
      e.currentTarget.blur();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      updateDraft(null);
      if (isProjectReplacing() || drag.current) return;
      if (!e.repeat) void tempo.finish();
      const next = round2(clamp(tempo.target + (e.key === "ArrowUp" ? step : -step)));
      if (next === tempo.target) return;
      keys.input(e.key, e.repeat, next, () => ({
        alive: () => tempo.moving,
        input: (value) => { tempo.preview(value, commands); return true; },
        commit: () => void tempo.finish(),
        cancel: () => tempo.cancel(),
      }));
    }
  };

  const onWheel = (e: WheelEvent<HTMLInputElement>) => {
    if (isProjectReplacing() || drag.current) return;
    wheel.current += e.deltaY;
    const notches = Math.trunc(wheel.current / WHEEL_UNITS);
    if (notches === 0) return;
    wheel.current -= notches * WHEEL_UNITS;
    keys.finish();
    // Scrolling up raises the tempo.
    updateDraft(null);
    tempo.preview(round2(clamp(tempo.target - notches * (e.shiftKey ? 0.1 : 1))), commands, true);
  };

  const onPointerDown = (e: PointerEvent<HTMLInputElement>) => {
    if ((drag.current && drag.current.pointer !== e.pointerId) || e.button !== 0 || !(e.buttons & 1) || isProjectReplacing()) return;
    keys.finish();
    void tempo.finish();
    // Chromium can drag the selected text and cancel the tempo pointer.
    // Focus explicitly on first press. Later clicks still position the caret.
    if (e.currentTarget !== document.activeElement) {
      e.preventDefault();
      e.currentTarget.focus();
    }
    drag.current = { pointer: e.pointerId, y: e.clientY, start: tempo.target, moved: false };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLInputElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    const dy = d.y - e.clientY;
    if (!d.moved && Math.abs(dy) < 3) return;
    if (!d.moved) {
      d.moved = true;
      // A drag is not an edit: leave the text field.
      discard.current = true;
      updateDraft(null);
      e.currentTarget.blur();
    }
    const unit = e.shiftKey ? 0.1 : 1;
    tempo.preview(round2(clamp(d.start + Math.round(dy / DRAG_PX) * unit)), commands);
  };
  const endDrag = (e: PointerEvent<HTMLInputElement>, cancel: boolean) => {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    drag.current = null;
    if (!d.moved) return;
    if (cancel) tempo.cancel();
    else void tempo.finish();
  };

  return (
    <input
      className="bpm-field"
      type="text"
      inputMode="decimal"
      aria-label="BPM"
      data-hint={`The tempo in beats per minute, ${BPM_MIN} to ${BPM_MAX}. Type it, scroll over it, or drag it up and down. Hold Shift for fine steps.`}
      value={draft ?? (shown ?? bpm).toFixed(2)}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => { void tempo.finish(); updateDraft(e.target.value); }}
      onBlur={(e) => {
        keys.finish();
        if (discard.current) discard.current = false;
        else if (draft !== null) commitText(e.currentTarget.value);
      }}
      onKeyDown={onKeyDown}
      onWheel={onWheel}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, false)}
      onPointerCancel={(e) => endDrag(e, true)}
      onLostPointerCapture={(e) => endDrag(e, true)}
    />
  );
}
