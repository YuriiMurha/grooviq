import { Popover as Base } from "@base-ui/react/popover";
import type { ReactNode, Ref, RefObject } from "react";
import { modalIsOpen, moveTab } from "./focus";
import "./popover.css";

interface Props {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  panel: Ref<HTMLDivElement>;
  initialFocus: () => HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
}

/** A nonmodal panel whose opener owns its toggle. */
export function Popover({ anchor, label, panel, initialFocus, onClose, children }: Props) {
  return (
    <Base.Root open modal={false} onOpenChange={(open, details) => {
      if (open || modalIsOpen()) return;
      // Press and focus can both precede the anchor's click, which owns the toggle.
      const target = details.reason === "outside-press" ? details.event.target
        : details.reason === "focus-out" && details.event instanceof FocusEvent ? details.event.relatedTarget : null;
      if (target instanceof Node && anchor.current?.contains(target)) return;
      onClose();
    }}>
      <Base.Portal>
        <Base.Positioner anchor={anchor} positionMethod="fixed" align="end" sideOffset={8} collisionPadding={8}
          collisionAvoidance={{ side: "none", align: "shift" }} className="kit-popover-position">
          <Base.Popup ref={panel} className="popover" aria-label={label} initialFocus={initialFocus}
            onKeyDown={event => {
              moveTab(event.currentTarget, event, false);
              // At the first control, let Base restore the opener. macOS Tab can skip it.
              if (event.key === "Tab" && event.shiftKey && !event.defaultPrevented) {
                event.preventDefault();
                onClose();
              }
            }}>
            {children}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
