import { useEffect, useLayoutEffect, useRef } from "react";
import { noticeLifetime } from "../browser/notices";
import { modalIsOpen } from "../project/shortcuts";
import type { bindAction, ToastAction } from "./action";

export interface Toast {
  id: number;
  message: string;
  warn: boolean;
  action?: ReturnType<typeof bindAction>;
  detail?: string;
}

type Controls = { onDismiss: (id: number) => void; execute: (command: ToastAction["command"]) => void };

function Notice({ toast, onDismiss, execute }: Controls & { toast: Toast }) {
  const box = useRef<HTMLDivElement>(null);
  const from = useRef<HTMLElement | null>(null);
  const { id, action } = toast;
  useEffect(() => {
    const dismiss = () => onDismiss(id);
    return noticeLifetime(() => {
      if (action && !action.valid()) dismiss();
      return document.hasFocus() && !document.hidden && !modalIsOpen() &&
        !box.current?.matches(":hover, :focus-within");
    }, dismiss, action ? 15000 : 6000);
  }, [action, id, onDismiss]);

  useLayoutEffect(() => {
    const node = box.current;
    return () => {
      if (node?.contains(document.activeElement)) from.current?.focus({ preventScroll: true });
    };
  }, []);

  function remember(previous: EventTarget | null) {
    if (previous instanceof HTMLElement && !box.current?.contains(previous)) from.current = previous;
  }
  function finish(run: boolean) {
    from.current?.focus({ preventScroll: true });
    onDismiss(id);
    if (run) action?.run(execute);
  }

  return <div ref={box} className={`toast${toast.warn ? " warn" : ""}`}
    onPointerDownCapture={() => remember(document.activeElement)}
    onFocusCapture={event => remember(event.relatedTarget)}>
    <div className="toast-body">
      <span>{toast.message}</span>
      {toast.detail && <details><summary>Details</summary>{toast.detail}</details>}
      {action && <button type="button" className="btn" onClick={() => finish(true)}>{action.label}</button>}
    </div>
    <button type="button" aria-label="Dismiss" onClick={() => finish(false)}>×</button>
  </div>;
}

export function Toasts({ toasts, ...controls }: Controls & { toasts: Toast[] }) {
  return (
    <div className="toasts" role="status" aria-label="Messages" aria-live="polite">
      {toasts.map(toast => <Notice key={toast.id} toast={toast} {...controls} />)}
    </div>
  );
}
