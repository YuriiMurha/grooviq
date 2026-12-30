import { Popover as Base } from "@base-ui/react/popover";
import { useMemo, useRef, type RefObject } from "react";
import { moveTab } from "./focus";
import { useContextDismiss } from "./useContextDismiss";

type Props = Base.Positioner.Props & {
  trigger?: RefObject<HTMLElement | null>;
  container?: Base.Portal.Props["container"];
  onDismiss: (escape: boolean) => void;
};

/** Keep the panel inside its owning dialog or toolbar. Its trigger owns the toggle. */
export function AnchoredPanel({ trigger, container, onDismiss, ...position }: Props) {
  return (
    <Base.Root open modal={false} onOpenChange={(open, details) => {
      if (open) return;
      const target = details.event instanceof FocusEvent ? details.event.relatedTarget : details.event.target;
      if (details.reason !== "escape-key" && target instanceof Node && trigger?.current?.contains(target)) return;
      onDismiss(details.reason === "escape-key");
    }}>
      <Base.Portal container={container} style={{ display: "contents" }}>
        <Base.Positioner positionMethod="fixed" align="start" sideOffset={6} collisionPadding={8}
          collisionBoundary={[]} collisionAvoidance={{ align: "shift" }} {...position} />
      </Base.Portal>
    </Base.Root>
  );
}

export function PointPopover({ point, dismiss, close, ...props }: Base.Popup.Props & {
  point: { x: number; y: number }; dismiss: () => void; close: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useMemo(() => ({ getBoundingClientRect: () => new DOMRect(point.x, point.y) }), [point]);
  useContextDismiss(panel, dismiss, true);
  return <AnchoredPanel anchor={anchor} sideOffset={0} className="kit-menu-position" onDismiss={escape => escape ? close() : dismiss()}>
    <Base.Popup ref={panel} finalFocus={false} {...props}
      onKeyDown={event => {
        moveTab(event.currentTarget, event, false);
        if (event.key === "Tab" && !event.defaultPrevented) {
          event.preventDefault();
          close();
        }
      }}
      initialFocus={() => panel.current?.querySelector<HTMLElement>('button:not([aria-disabled="true"]):not([disabled])') ?? null} />
  </AnchoredPanel>;
}
