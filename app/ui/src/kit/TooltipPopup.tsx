import { Tooltip } from "@base-ui/react/tooltip";
import "./menu.css";

export default function TooltipPopup({ anchor }: { anchor: HTMLElement }) {
  return (
    <Tooltip.Root open disableHoverablePopup>
      <Tooltip.Portal>
        <Tooltip.Positioner className="kit-tip" anchor={anchor} positionMethod="fixed" sideOffset={10}>
          <Tooltip.Popup role="tooltip">{anchor.dataset.tooltip}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
