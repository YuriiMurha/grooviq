import { useContextDismiss } from "./useContextDismiss";
import { useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { openingIndex } from "./openingIndex";
import { Icon, type IconName } from "./icons";

type Popup = typeof import("./MenuPopup").default;

let popupFile: Promise<Popup> | undefined;

function loadPopup() {
  return popupFile ??= import("./MenuPopup").then((module) => module.default);
}

export interface MenuEntry<Action extends string> {
  action: Action;
  label: string;
  icon: IconName;
  hint?: string;
  shortcut?: string;
  /** Starts a labelled group that continues to the next label or end of the menu. */
  group?: string;
  dialog?: boolean;
  detail?: string;
  disabled?: boolean;
  checked?: { kind: "radio" | "checkbox"; value: boolean };
}

interface Props<Action extends string> {
  label: string;
  heading?: string;
  notes?: readonly string[];
  triggerClass: string;
  title?: string;
  tooltip?: string;
  triggerRef?: Ref<HTMLButtonElement>;
  openRef?: Ref<(button: HTMLButtonElement, index: number) => void>;
  sideFallback?: boolean;
  hint?: string;
  children: ReactNode;
  items: readonly MenuEntry<Action>[];
  onAction: (action: Action) => void;
  onError?: (message: string) => void;
}

function useSurface(label: string, button: HTMLElement | null, items: ContextProps["items"], close: () => void,
  onError?: (message: string) => void, context = false) {
  const popup = useRef<HTMLDivElement>(null);
  const [Popup, setPopup] = useState<Popup | null>(null);
  const dismissMenu = useEffectEvent(close);
  useEffect(() => {
    if (Popup) return;
    let cancelled = false;
    const load = () => {
      loadPopup().then((component) => {
        if (!cancelled) setPopup(() => component);
      }, () => {
        // A failed idle load is silent. Only a press should show a warning.
        if (cancelled || !button) return;
        dismissMenu();
        onError?.(`Couldn’t open the ${label} menu. Keyboard shortcuts still work.`);
      });
    };
    let cancelIdle: (() => void) | undefined;
    if (button) load();
    else if (window.requestIdleCallback) {
      const idle = window.requestIdleCallback(load);
      cancelIdle = () => window.cancelIdleCallback(idle);
    } else {
      const timer = window.setTimeout(load, 150);
      cancelIdle = () => window.clearTimeout(timer);
    }
    return () => { cancelled = true; cancelIdle?.(); };
  }, [Popup, button, label, onError]);

  const [initialIndex, setInitialIndex] = useState(0);
  const typed = useRef({ text: "", until: 0 });

  // Carry a prefix across the lazy import, even when focus moves in the middle of a word.
  function typeAhead(key: string) {
    const now = performance.now();
    const prefix = typed.current.until > now ? typed.current.text : "";
    const text = prefix + key.toLowerCase();
    const match = items.findIndex(item => item.label.toLowerCase().startsWith(text));
    typed.current = { text: match < 0 ? "" : text, until: now + 500 };
    return match;
  }

  const earlyKey = useEffectEvent((event: KeyboardEvent) => {
    if (!button || popup.current || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter" || event.key === " ") {
      const item = items[initialIndex];
      if (event.repeat || !item || item.disabled) return;
      close();
      button.focus({ preventScroll: true });
      item.pick();
    } else {
      const match = event.key.length === 1 ? typeAhead(event.key) : -1;
      if (event.key.length !== 1) typed.current.text = "";
      setInitialIndex(match < 0 ? openingIndex(items, initialIndex, event.key) : match);
    }
  });

  // The first press may still be loading the popup. Dismiss synchronously so
  // a late import cannot reopen it or pass Escape to the surrounding dialog.
  useLayoutEffect(() => {
    if (!button) return;
    const trigger = button;
    function dismiss(event: KeyboardEvent) {
      const backToTrigger = event.key === "Tab" && (context || (event.shiftKey && popup.current?.contains(event.target as Node)));
      if (event.isComposing) return;
      if (event.key !== "Escape" && !backToTrigger) return earlyKey(event);
      event.preventDefault();
      event.stopPropagation();
      dismissMenu();
      trigger.focus({ preventScroll: true });
    }
    function outside(event: PointerEvent) {
      const toggle = !context || trigger.matches('button[aria-haspopup="menu"]');
      if (!(toggle && trigger.contains(event.target as Node)) && !popup.current?.contains(event.target as Node)) {
        dismissMenu();
      }
    }
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("pointerdown", outside, true);
    };
  }, [button, context]);

  return { popup, Popup, initialIndex,
    reset(index: number) { typed.current.text = ""; setInitialIndex(index); },
    continueTyping: (key: string) => typed.current.text && typed.current.until > performance.now() ? typeAhead(key) : -1,
  };
}

interface ContextProps {
  label: string;
  button: HTMLElement;
  point?: { x: number; y: number };
  dismissOnWheel?: boolean;
  items: (MenuEntry<string> & { pick: () => void })[];
  onClose: () => void;
  onError: (message: string) => void;
}

export function ContextMenu({ label, button, point, items, onClose, onError, dismissOnWheel }: ContextProps) {
  const { popup, Popup, initialIndex, continueTyping } = useSurface(label, button, items, onClose, onError, true);
  useContextDismiss(popup, onClose, dismissOnWheel);
  return Popup && <Popup label={label} initialIndex={initialIndex} button={button} popup={popup} continueTyping={continueTyping}
    context point={point} items={items} onClose={onClose} />;
}

export function Menu<Action extends string>({ label, heading, notes, triggerClass, triggerRef, openRef, sideFallback, title, tooltip, hint, children, items, onAction, onError }: Props<Action>) {
  const [button, setButton] = useState<HTMLButtonElement | null>(null);

  const entries = button ? items.map(item => ({ ...item, pick: () => onAction(item.action) })) : [];
  const { popup, Popup, initialIndex, reset, continueTyping } = useSurface(label, button, entries, () => setButton(null), onError);
  function open(trigger: HTMLButtonElement, index = 0) {
    reset(index);
    setButton(trigger);
  }
  useImperativeHandle(openRef, () => open);

  return (
    <>
      <button ref={triggerRef} type="button" className={triggerClass} title={title} data-hint={hint}
        data-tooltip={tooltip} aria-label={tooltip}
        aria-haspopup="menu" aria-expanded={!!button}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          // Default mousedown focus would steal focus back after a warm open.
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          if (button) setButton(null);
          else open(event.currentTarget);
        }}
        onClick={(event) => {
          if (event.detail !== 0) return;
          if (button) setButton(null);
          else open(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (event.key === "Tab") {
            setButton(null);
            return;
          }
          if (button || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          open(event.currentTarget, event.key === "ArrowUp" ? items.length - 1 : 0);
        }}>
        {children}
        {!sideFallback && <Icon name="chevron-down" size={10} />}
      </button>
      {button && Popup && (
        <Popup heading={heading} notes={notes} sideFallback={sideFallback} initialIndex={initialIndex} label={label} button={button} popup={popup} onClose={() => setButton(null)}
          continueTyping={continueTyping} items={entries} />
      )}
    </>
  );
}
