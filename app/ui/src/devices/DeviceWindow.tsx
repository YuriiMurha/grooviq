import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { DeviceScale } from "./deviceScale";
import { DESIGN_H, DESIGN_W, type DeviceViewport, type Placement } from "./windowPlacement";
import { moveDevice, useDeviceLocation } from "./windows";
import { FOCUSABLE, moveTab } from "../kit/focus";

interface Props {
  /** The channel's name. */
  title: string;
  /** What the device is ("Synth"). */
  device: string;
  /** The channel's colour, 0..5. */
  color: number;
  channelId: number;
  /** Stacking order: higher is in front. */
  z: number;
  /** Controls in the title bar, after the title. */
  toolbar?: ReactNode;
  /** Editors with a narrow layout take the available pixels at normal text size. */
  reflow?: boolean;
  /** Where focus goes back to on close. */
  opener: HTMLElement | null;
  onClose: () => void;
  onEscape?: () => boolean;
  onRaise: () => void;
  children: ReactNode;
}

/** An in-app floating window for a device: laid out at the design size and scaled down to fit,
 * dragged by its title bar, closed with × or Escape. Focus moves in when it opens, Tab stays
 * inside it, and focus goes back to the opener when it closes. */
export function DeviceWindow({ title, device, color, channelId, z, toolbar, reflow, opener, onClose, onEscape, onRaise, children }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const location = useDeviceLocation(channelId);
  const drag = useRef<{ x: number; y: number; start: Placement; view: DeviceViewport } | null>(null);

  // Focus in on open, back to the opener on close.
  const back = useRef(opener);
  useLayoutEffect(() => {
    const before = back.current ?? (document.activeElement as HTMLElement | null);
    const root = box.current;
    const first = root?.querySelector<HTMLElement>("[data-autofocus]") ?? root?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  if (!location) return null;
  const { view, place } = location;
  const { scale, frameHeight } = view;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      if (e.repeat) return;
      if (drag.current && onEscape) {
        moveDevice(channelId, drag.current.start, drag.current.view);
        drag.current = null;
      } else if (!onEscape?.()) onClose();
    } else moveTab(e.currentTarget, e, true);
  };

  const onBarDown = (e: PointerEvent<HTMLDivElement>) => {
    // Only the bar itself drags, not the controls on it.
    if (e.button !== 0 || (e.target as Element).closest("button, [role='slider'], [role='radiogroup']")) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
    drag.current = { x: e.clientX, y: e.clientY, start: place, view };
  };
  const onBarMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    moveDevice(channelId, { x: d.start.x + e.clientX - d.x, y: d.start.y + e.clientY - d.y }, d.view);
  };
  const endDrag = () => {
    drag.current = null;
  };

  const label = `${title} ${device.toLowerCase()}`;
  return (
    <div
      className="device-window"
      style={
        {
          left: place.x,
          top: view.top + place.y,
          width: DESIGN_W * scale,
          height: frameHeight * scale,
          zIndex: 30 + z,
          "--ink": `var(--ink-${color + 1})`,
        } as CSSProperties
      }
      onPointerDownCapture={onRaise}
      onFocusCapture={onRaise}
    >
      <div
        ref={box}
        className={frameHeight < DESIGN_H ? "device-frame compact" : "device-frame"}
        role="dialog"
        aria-label={label}
        data-device-window=""
        style={reflow ? { width: "100%", height: "100%", containerType: "inline-size" }
          : { width: DESIGN_W, height: frameHeight, transform: scale === 1 ? undefined : `scale(${scale})` }}
        onKeyDown={onKeyDown}
      >
        <div
          className="device-bar"
          data-hint={`The ${label}. Drag here to move the window; Escape or × closes it.`}
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        >
          <span className="device-dot" aria-hidden="true" />
          <h2 className="device-title">{title}</h2>
          <span className="device-kind">{device}</span>
          {toolbar}
          <button type="button" className="device-close" aria-label={`Close the ${label}`} data-hint={`Closes the ${label} (Escape).`} onClick={onClose}>
            <svg viewBox="0 0 10 10" aria-hidden="true">
              <path d="M2 2L8 8M8 2L2 8" />
            </svg>
          </button>
        </div>
        <DeviceScale.Provider value={reflow ? 1 : scale}>{children}</DeviceScale.Provider>
      </div>
    </div>
  );
}
