import { useId, useMemo } from "react";
import type { ArrangementOperation, ArrangementPage, ArrangementStamp, ClipSummary } from "../../api/arrangement";
import { Icon } from "../../kit/icons";
import { useAutomationCreation } from "./creationContext";
import { automationOrder } from "./order";

type Props = {
  page: ArrangementStamp & Pick<ArrangementPage, "clips" | "tracks">;
  selection: readonly ClipSummary[];
  disabled: boolean;
  onEdit: (operation: ArrangementOperation, still: () => boolean) => void;
};

export function AutomationOrder({ page, selection, disabled, onEdit }: Props) {
  const automation = useAutomationCreation();
  const description = useId();
  const order = useMemo(() => automationOrder(page, selection), [page, selection]);
  if (!order) return null;
  const { ids, front, back, status } = order;
  const move = (toFront: boolean) => {
    if (disabled || !(toFront ? front : back)) return;
    const still = automation?.captureEditGuard(page);
    if (typeof still === "function") onEdit({ kind: toFront ? "bringAutomationToFront" : "sendAutomationToBack", clips: ids }, still);
  };
  return <div className="automation-actions automation-order" role="group" aria-label="Automation clip order">
    <button type="button" aria-disabled={disabled || !front} aria-describedby={description} onClick={() => move(true)}>
      <Icon name="arrow-up-narrow-wide" />Bring to front
    </button>
    <button type="button" aria-disabled={disabled || !back} aria-describedby={description} onClick={() => move(false)}>
      <Icon name="arrow-down-wide-narrow" />Send to back
    </button>
    <span id={description} aria-live="polite">{!front && !back ? "No other clip moves this knob here" : status}</span>
  </div>;
}
