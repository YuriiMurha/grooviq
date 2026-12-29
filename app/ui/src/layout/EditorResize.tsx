import { useCallback, useEffect, useRef } from "react";
import { registerGestureCancellation } from "../project/pending";
import { resizeKey, type SizeRange } from "./editorHeight";
import type { resizeLimits } from "../rack/rackLayout";

type Props = {
  controls: string;
  range: ReturnType<typeof resizeLimits>;
  edge: number;
  height: number;
  onPreview: (preview: number | null) => void;
  onCommit: (height: number) => void;
};

export function EditorResize({ range, height, ...props }: Props) {
  return <ResizeGrip {...props} range={range} value={height} limits={range.edge} sizeAt={range.heightAt} />;
}

type GripProps = Omit<Props, "height" | "range"> & {
  range: SizeRange;
  value: number;
  limits: SizeRange;
  sizeAt: (position: number) => number;
  resetWidth?: () => void;
};

/** Preview only while captured. A lost pointer, Escape or project transition
 * discards the preview and leaves the remembered size alone. */
export function ResizeGrip({ controls, range, edge, value, limits, sizeAt, onPreview, onCommit, resetWidth }: GripProps) {
  const axis = resetWidth ? "clientX" : "clientY";
  const drag = useRef<{ id: number; offset: number; edge: number; element: HTMLDivElement } | null>(null);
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
  return <div className={resetWidth ? "browser-resize" : "editor-resize"} role="separator"
    aria-label={resetWidth ? "Sound browser width" : "Notes height"} aria-controls={controls}
    aria-orientation={resetWidth ? "vertical" : "horizontal"} aria-valuenow={value} aria-valuetext={`${value} of ${range.max} pixels`}
    aria-valuemin={range.min} aria-valuemax={range.max} aria-disabled={fixed} tabIndex={fixed ? -1 : 0}
    onDoubleClick={resetWidth}
    data-hint={resetWidth ? "Drag to resize Sounds. Use Left and Right for one pixel, Shift for ten. Double-click to reset." :
      fixed ? "Maximize notes for more room." : "Drag to resize notes. Use Up and Down for one pixel, Shift for ten."}
    onPointerDown={(event) => {
      if (fixed || event.button !== 0 || drag.current) return;
      const element = event.currentTarget;
      try { element.setPointerCapture(event.pointerId); } catch { return; }
      event.preventDefault();
      element.focus({ preventScroll: true });
      drag.current = { id: event.pointerId, offset: event[axis] - edge, edge, element };
    }}
    onPointerMove={(event) => {
      const held = drag.current;
      if (held?.id !== event.pointerId) return;
      const position = Math.round(event[axis] - held.offset);
      onPreview(position === held.edge ? null : sizeAt(position));
    }}
    onPointerUp={(event) => {
      const held = drag.current;
      if (held?.id !== event.pointerId) return;
      const position = Math.round(event[axis] - held.offset);
      cancel();
      if (position !== held.edge) onCommit(sizeAt(position));
    }}
    onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) cancel(); }}
    onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) cancel(); }}
    onKeyDown={(event) => {
      if (drag.current) {
        if (event.key === "Escape") { event.preventDefault(); cancel(); }
        return;
      }
      if (fixed || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const next = resizeKey(limits, edge, event.key, event.shiftKey, axis);
      if (next === null) return;
      event.preventDefault();
      if (next !== edge) onCommit(sizeAt(next));
    }} />;
}
