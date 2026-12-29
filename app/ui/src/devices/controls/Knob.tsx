import { modifiedKey, useKeyAdjustment } from "../../project/keyAdjustment";
import { useRef, type CSSProperties, type KeyboardEvent } from "react";
import { useVerticalDrag, type ParamControl } from "./gesture";
import { keyValue, toNorm, type ParamRange } from "./paramDrag";

/** The knob's arc: 270° from the lower left. */
const ARC_START = 135;
const ARC_SWEEP = 270;
const R = 26;

function polar(degrees: number, radius: number) {
  const angle = degrees * Math.PI / 180;
  return `${(32 + radius * Math.cos(angle)).toFixed(2)} ${(32 + radius * Math.sin(angle)).toFixed(2)}`;
}

const TRACK = `M${polar(ARC_START, R)}A${R} ${R} 0 1 1 ${polar(ARC_START + ARC_SWEEP, R)}`;
const SCALE = Array.from({ length: 11 }, (_, i) => {
  const angle = ARC_START + ARC_SWEEP * i / 10;
  return `M${polar(angle, i % 5 ? 29.5 : 28.5)}L${polar(angle, i % 5 ? 32 : 33)}`;
}).join("");

const GESTURES = "Drag up or down (Shift for fine), scroll or use the arrow keys; double-click resets it.";

export interface KnobProps {
  control: ParamControl;
  /** The parameter id, for `data-param`. */
  id: string;
  param: ParamRange;
  value: number;
  /** The short label under the knob. */
  label: string;
  /** The accessible name ("Osc 1 level"). */
  name: string;
  /** The value as words, with its unit. */
  format: (value: number) => string;
  /** What it does (one sentence); the gestures are added. */
  does: string;
  /** `knob` a rotary control; `field` a small number box (same gestures). */
  variant?: "knob" | "field";
  /** Label and value beside the knob instead of under it. */
  row?: boolean;
  /** Knob diameter, CSS px. */
  size?: number;
  disabled?: boolean;
  onContextAction?: (anchor: HTMLDivElement, at: { x: number; y: number }) => void;
}

/** A device control: drag vertically (Shift fine), wheel, arrow keys, Home/End, double-click for
 * the default. Drags, wheel turns and held keys are gestures of the editor's owner.
 * Double-click is a one-shot change. */
export function Knob({ id, param, value, label, name, format, does, variant = "knob", row, size, control, disabled = false, onContextAction }: KnobProps) {
  const el = useRef<HTMLDivElement>(null);
  const { dragging, pointer } = useVerticalDrag(param, value, control, el, disabled);

  const keys = useKeyAdjustment();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!disabled && onContextAction && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !dragging) {
        const rect = e.currentTarget.getBoundingClientRect();
        onContextAction(e.currentTarget, { x: rect.left, y: rect.bottom });
      }
      return;
    }
    if (modifiedKey(e)) return;
    const current = keys.current(e.key, value);
    const next = keyValue(param, current, e.key, e.shiftKey);
    if (next === null) return;
    e.preventDefault();
    if (!disabled && next !== current) keys.input(e.key, e.repeat, next, () => control.begin());
  };

  const text = format(value);
  const n = toNorm(param, value);
  const bipolar = param.curve === "lin" && param.min < 0 && param.max > 0;
  const zero = bipolar ? toNorm(param, 0) : 0;
  const from = ARC_START + ARC_SWEEP * zero;
  const to = ARC_START + ARC_SWEEP * n;

  return (
    <div
      ref={el}
      className={`dctl ${variant === "field" ? "dfield" : "dknob"}${row ? " row" : ""}${dragging ? " dragging" : ""}`}
      role="slider"
      tabIndex={0}
      aria-label={name}
      aria-disabled={disabled || undefined}
      aria-valuemin={param.min}
      aria-valuemax={param.max}
      aria-valuenow={Number(value.toFixed(4))}
      aria-valuetext={text}
      aria-haspopup={onContextAction ? "menu" : undefined}
      aria-keyshortcuts={onContextAction ? "Shift+F10" : undefined}
      data-param={id}
      data-hint={`${does} ${GESTURES}`}
      style={{
        "--ks": size ? `${size}px` : undefined,
        "--n": n.toFixed(4),
        "--zero": zero.toFixed(4),
        "--home": toNorm(param, param.default).toFixed(4),
      } as CSSProperties}
      onKeyDown={onKeyDown}
      onBlur={keys.finish}
      onContextMenu={!disabled && onContextAction ? (event => {
        event.preventDefault();
        event.stopPropagation();
        if (!dragging) onContextAction(event.currentTarget, { x: event.clientX, y: event.clientY });
      }) : undefined}
      onDoubleClick={() => {
        if (!disabled && value !== param.default) control.set(param.default);
      }}
      {...pointer}
    >
      {variant === "knob" && (
        <span className="dk-dial" aria-hidden="true">
          <svg viewBox="0 0 64 64">
            <path className="dk-scale" d={SCALE} />
            <path className="dk-track" d={TRACK} />
            <path className="dk-arc" d={TRACK} pathLength={ARC_SWEEP}
              visibility={Math.abs(to - from) < 0.8 ? "hidden" : undefined} />
            <circle className="dk-body" cx="32" cy="32" r="19" />
            <line className="dk-ptr" x1="32" y1="25" x2="32" y2="15" transform={`rotate(${(to - 270).toFixed(2)} 32 32)`} />
          </svg>
          <i className="dk-cap" />
        </span>
      )}
      <span className="dk-label">{label}</span>
      <span className="dk-value">{text}</span>
    </div>
  );
}
