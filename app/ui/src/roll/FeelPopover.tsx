import { Popover as Base } from "@base-ui/react/popover";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { AnchoredPanel } from "../kit/AnchoredPanel";
import { Icon } from "../kit/icons";
import "./feelPopover.css";

interface Props {
  icons?: boolean;
  overflow?: RefObject<HTMLButtonElement | null>;
  cancel: () => void;
  children: ReactNode;
}

export function FeelPopover({ icons, overflow, cancel, children }: Props) {
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const anchor = overflow ?? trigger;
  const close = useCallback(() => {
    cancel();
    if (details.current) details.current.open = false;
    setOpen(false);
  }, [cancel]);

  useLayoutEffect(() => {
    if (!open) return;
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("blur", close);
      cancel();
    };
  }, [open, cancel, close]);

  const present = useCallback((panel: HTMLDivElement | null) => {
    if (!panel || !panel.showPopover || !panel.hidePopover) return;
    // Keep the captured knob in the top layer while the anchor moves into More.
    panel.popover = "manual";
    panel.showPopover();
    // An external hide and a captured release can occur before the queued toggle.
    const hiding = (event: ToggleEvent) => { if (event.newState === "closed") close(); };
    panel.addEventListener("beforetoggle", hiding);
    return () => panel.removeEventListener("beforetoggle", hiding);
  }, [close]);

  return (
    <details ref={details} className="roll-feel" open={open}>
      <summary ref={trigger} className="roll-tool" aria-label="Feel" data-tooltip="Feel"
        data-hint="Set the strum and humanize amounts." onClick={event => {
          event.preventDefault();
          if (open) close();
          else setOpen(true);
        }}>
        {icons ? <Icon name="sliders-horizontal" /> : "Feel"}
      </summary>
      {open && <AnchoredPanel trigger={trigger} container={details} anchor={anchor} ref={present}
        className="roll-feel-panel" role="group" aria-label="Transform amounts"
        // Floating UI rounds the origin, but the knobs' intrinsic width is fractional.
        collisionPadding={{ top: 8, left: 8, right: 9, bottom: 8 + (document.querySelector(".hintbar")?.clientHeight ?? 0) }}
        onDismiss={escape => {
          close();
          if (escape) anchor.current?.focus({ preventScroll: true });
        }}>
        <Base.Popup aria-label="Feel controls" data-project-keys="" finalFocus={false}
          onBlur={event => {
            // Base defers outside focus during a pointer gesture. A held knob must
            // retire before a release can commit in another editor.
            if (event.relatedTarget instanceof Node && !details.current?.contains(event.relatedTarget)) close();
          }}>
          {children}
        </Base.Popup>
      </AnchoredPanel>}
    </details>
  );
}
