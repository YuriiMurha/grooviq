import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";

const FOCUSABLE =
  "button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])";

type OpenModal = { dialog: HTMLDialogElement; restoreFocus: HTMLElement | null };
const openModals: OpenModal[] = [];

function focusFirst(dialog: HTMLDialogElement) {
  const first = dialog.querySelector<HTMLElement>("[data-autofocus]") ?? dialog.querySelector<HTMLElement>(FOCUSABLE);
  first?.focus();
}

interface Props {
  title: string;
  descriptionId?: string;
  /** Escape calls this. Leave it out for a dialog that must be answered. */
  onDismiss?: () => void;
  children: ReactNode;
}

/** A modal dialog: it takes focus (the element marked `data-autofocus`, else the first control),
 * keeps Tab inside, gives focus back when it closes, and Escape dismisses it if it can be. */
export function Modal({ title, descriptionId, onDismiss, children }: Props) {
  const box = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = box.current;
    if (!dialog) return;
    const entry = {
      dialog,
      restoreFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    dialog.showModal();
    openModals.push(entry);
    focusFirst(dialog);
    return () => {
      const index = openModals.indexOf(entry);
      const above = openModals[index + 1];
      // An overlapping dialog may outlive the one containing its original focus target.
      if (above && dialog.contains(above.restoreFocus)) above.restoreFocus = entry.restoreFocus;
      openModals.splice(index, 1);
      dialog.close();
      if (!above && entry.restoreFocus?.isConnected && document.activeElement !== entry.restoreFocus) {
        entry.restoreFocus.focus();
      }
    };
  }, []);

  useLayoutEffect(() => {
    const dialog = box.current;
    // Export can replace the focused button when its options, progress or result changes.
    if (dialog && openModals.at(-1)?.dialog === dialog && !dialog.contains(document.activeElement)) {
      focusFirst(dialog);
    }
  });

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    // Holding a key that opens a new prompt must not activate its newly focused button.
    if (e.repeat && (e.key === "Enter" || e.key === " ") && e.target instanceof HTMLButtonElement) {
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDismiss?.();
    } else if (e.key === "Tab" && box.current) {
      const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      if (!firstItem || !lastItem) return;
      if (e.shiftKey && document.activeElement === firstItem) {
        e.preventDefault();
        lastItem.focus();
      } else if (!e.shiftKey && document.activeElement === lastItem) {
        e.preventDefault();
        firstItem.focus();
      }
    }
  };

  const onNativeClose = (event: SyntheticEvent<HTMLDialogElement>) => {
    const dialog = event.currentTarget;
    // Cleanup removes the entry before closing. A queued close also cannot re-close an open panel.
    if (event.target !== dialog || dialog.open || !dialog.isConnected
      || !openModals.some((entry) => entry.dialog === dialog)) return;
    if (onDismiss) {
      onDismiss();
    } else {
      dialog.showModal();
      focusFirst(dialog);
    }
  };

  return (
    <dialog
      ref={box}
      className="modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        // A non-cancelable native request is recovered by the close handler.
        if (event.cancelable) {
          event.preventDefault();
          onDismiss?.();
        }
      }}
      onClose={onNativeClose}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}
