import { useCallback, useEffect, useRef } from "react";
import { registerGestureCancellation } from "../project/pending";
import { draggedHeight, heightKey, type HeightRange } from "./editorHeight";

type Props = {
  controls: string;
  range: HeightRange;
  height: number;
  onPreview: (height: number | null) => void;
  onCommit: (height: number) => void;
};

/** Preview only while captured. A lost pointer, Escape or project transition
 * discards the preview and leaves the remembered size alone. */
export function EditorResize({ controls, range, height, onPreview, onCommit }: Props) {
  const drag = useRef<{ id: number; y: number; start: number; element: HTMLDivElement } | null>(null);
  const cancel = useCallback(() => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    if (held.element.hasPointerCapture(held.id)) held.element.releasePointerCapture(held.id);
    onPreview(null);
  }, [onPreview]);
  useEffect(() => {
    const unregister = registerGestureCancellation(cancel);
    window.addEventListener("blur", cancel);
    return () => { unregister(); window.removeEventListener("blur", cancel); cancel(); };
  }, [cancel]);

  const fixed = range.min === range.max;
  return <div className="editor-resize" role="separator" aria-label="Notes height" aria-controls={controls}
    aria-orientation="horizontal" aria-valuenow={height} aria-valuetext={`${height} pixels`}
    aria-valuemin={range.min} aria-valuemax={range.max} aria-disabled={fixed} tabIndex={fixed ? -1 : 0}
    data-hint={fixed ? "Maximize notes for more room." : "Drag to resize notes. Use Up and Down for one pixel, Shift for ten."}
    onPointerDown={(event) => {
      if (fixed || event.button !== 0 || drag.current) return;
      const element = event.currentTarget;
      try { element.setPointerCapture(event.pointerId); } catch { return; }
      event.preventDefault();
      element.focus({ preventScroll: true });
      drag.current = { id: event.pointerId, y: event.clientY, start: height, element };
    }}
    onPointerMove={(event) => {
      const held = drag.current;
      if (held?.id === event.pointerId) onPreview(draggedHeight(range, held.start, event.clientY - held.y));
    }}
    onPointerUp={(event) => {
      const held = drag.current;
      if (held?.id !== event.pointerId) return;
      const next = draggedHeight(range, held.start, event.clientY - held.y);
      cancel();
      if (next !== held.start) onCommit(next);
    }}
    onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) cancel(); }}
    onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) cancel(); }}
    onKeyDown={(event) => {
      if (drag.current) {
        if (event.key === "Escape") { event.preventDefault(); cancel(); }
        return;
      }
      if (fixed || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const next = heightKey(range, height, event.key, event.shiftKey);
      if (next === null) return;
      event.preventDefault();
      if (next !== height) onCommit(next);
    }} />;
}
