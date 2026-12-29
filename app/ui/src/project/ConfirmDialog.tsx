import { useId } from "react";
import { Icon } from "../kit/icons";
import { Dialog } from "../kit/Dialog";

export interface ConfirmAction {
  label: string;
  /** The hint-bar sentence. */
  hint: string;
  onSelect: () => void;
  /** The suggested answer: it has focus first. */
  primary?: boolean;
  danger?: boolean;
}

interface Props {
  title: string;
  message: string;
  actions: ConfirmAction[];
  onDismiss?: () => void;
}

/** A question with a row of answers ("Save changes?", the crash recovery offer). */
export function ConfirmDialog({ title, message, actions, onDismiss }: Props) {
  const messageId = useId();
  return (
    <Dialog title={title} descriptionId={messageId} onDismiss={onDismiss}>
      <p id={messageId} className="modal-message">{message}</p>
      <div className="modal-actions">
        {actions.map((a) => (
          <button
            key={a.label}
            type="button"
            className={`btn${a.primary ? " primary" : ""}${a.danger ? " danger" : ""}`}
            data-autofocus={a.primary ? "" : undefined}
            data-hint={a.hint}
            onClick={a.onSelect}
          >
            {a.danger && <Icon name="triangle-alert" />}
            {a.label}
          </button>
        ))}
      </div>
    </Dialog>
  );
}
