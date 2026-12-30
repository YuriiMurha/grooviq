import { Popover as Base } from "@base-ui/react/popover";
import type { RefObject } from "react";

type Props = Base.Positioner.Props & {
  trigger: RefObject<HTMLElement | null>;
  container: Base.Portal.Props["container"];
  onDismiss: (escape: boolean) => void;
};

/** Keep the panel inside its owning dialog or toolbar. Its trigger owns the toggle. */
export function AnchoredPanel({ trigger, container, onDismiss, ...position }: Props) {
  return (
    <Base.Root open modal={false} onOpenChange={(open, details) => {
      if (open) return;
      const target = details.event instanceof FocusEvent ? details.event.relatedTarget : details.event.target;
      if (details.reason !== "escape-key" && target instanceof Node && trigger.current?.contains(target)) return;
      onDismiss(details.reason === "escape-key");
    }}>
      <Base.Portal container={container} style={{ display: "contents" }}>
        <Base.Positioner positionMethod="fixed" align="start" sideOffset={6} collisionPadding={8}
          collisionBoundary={[]} collisionAvoidance={{ align: "shift" }} {...position} />
      </Base.Portal>
    </Base.Root>
  );
}
