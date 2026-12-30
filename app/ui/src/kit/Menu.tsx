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
  disabled?: boolean;
  checked?: { kind: "radio" | "checkbox"; value: boolean };
}

interface Props<Action extends string> {
  label: string;
  triggerClass: string;
  title?: string;
  triggerRef?: Ref<HTMLButtonElement>;
  openRef?: Ref<(button: HTMLButtonElement, index: number) => void>;
  sideFallback?: boolean;
  hint?: string;
  children: ReactNode;
  items: readonly MenuEntry<Action>[];
  onAction: (action: Action) => void;
  onError?: (message: string) => void;
}

function useSurface(label: string, button: HTMLElement | null, close: () => void,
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

  // The first press may still be loading the popup. Dismiss synchronously so
  // a late import cannot reopen it or pass Escape to the surrounding dialog.
  useLayoutEffect(() => {
    if (!button) return;
    const trigger = button;
    function dismiss(event: KeyboardEvent) {
      const backToTrigger = event.key === "Tab" && (context || (event.shiftKey && popup.current?.contains(event.target as Node)));
      if (event.isComposing || (event.key !== "Escape" && !backToTrigger)) return;
      event.preventDefault();
      event.stopPropagation();
      dismissMenu();
      trigger.focus({ preventScroll: true });
    }
    function outside(event: PointerEvent) {
      const toggle = !context || trigger.matches('[aria-haspopup="menu"]');
      if (!(toggle && trigger.contains(event.target as Node)) && !popup.current?.contains(event.target as Node)) {
        dismissMenu();
      }
    }
    if (context) window.addEventListener("blur", dismissMenu);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("pointerdown", outside, true);
    return () => {
      if (context) window.removeEventListener("blur", dismissMenu);
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("pointerdown", outside, true);
    };
  }, [button, context]);

  return { popup, Popup };
}

interface ContextProps {
  label: string;
  button: HTMLElement;
  point?: { x: number; y: number };
  items: (MenuEntry<string> & { pick: () => void })[];
  onClose: () => void;
  onError: (message: string) => void;
}

export function ContextMenu({ label, button, point, items, onClose, onError }: ContextProps) {
  const { popup, Popup } = useSurface(label, button, onClose, onError, true);
  const [index, setIndex] = useState(0);
  const earlyKey = useEffectEvent((event: KeyboardEvent) => {
    if (popup.current || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter" || event.key === " ") {
      if (event.repeat) return;
      onClose();
      button.focus({ preventScroll: true });
      items[index]?.pick();
    } else setIndex(openingIndex(items, index, event.key));
  });
  useLayoutEffect(() => {
    if (Popup) return;
    window.addEventListener("keydown", earlyKey, true);
    return () => window.removeEventListener("keydown", earlyKey, true);
  }, [Popup]);
  return Popup && <Popup label={label} initialIndex={index} button={button} popup={popup}
    context point={point} items={items} onClose={onClose} />;
}

export function Menu<Action extends string>({ label, triggerClass, triggerRef, openRef, sideFallback, title, hint, children, items, onAction, onError }: Props<Action>) {
  const [button, setButton] = useState<HTMLButtonElement | null>(null);

  const [initialIndex, setInitialIndex] = useState(0);
  const typed = useRef({ text: "", until: 0 });

  function open(trigger: HTMLButtonElement, index = 0) {
    typed.current.text = "";
    setInitialIndex(index);
    setButton(trigger);
  }

  // Carry a prefix across the lazy import, even when focus moves in the middle of a word.
  function typeAhead(key: string) {
    const now = performance.now();
    const prefix = typed.current.until > now ? typed.current.text : "";
    const text = prefix + key.toLowerCase();
    const match = items.findIndex(item => item.label.toLowerCase().startsWith(text));
    typed.current = { text: match < 0 ? "" : text, until: now + 500 };
    return match;
  }

  useImperativeHandle(openRef, () => open, []);
  const { popup, Popup } = useSurface(label, button, () => setButton(null), onError);

  return (
    <>
      <button ref={triggerRef} type="button" className={triggerClass} title={title} data-hint={hint}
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
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
          if (!button) {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            open(event.currentTarget, event.key === "ArrowUp" ? items.length - 1 : 0);
            return;
          }
          // Until the popup takes focus, keep early navigation on the menu
          // instead of sending letters or Space to the instrument.
          event.stopPropagation();
          event.preventDefault();
          if (event.key === "Enter" || event.key === " ") {
            if (event.repeat) return;
            const item = items[initialIndex];
            if (item && !item.disabled) {
              setButton(null);
              onAction(item.action);
            }
          } else {
            const match = event.key.length === 1 ? typeAhead(event.key) : -1;
            if (event.key.length !== 1) typed.current.text = "";
            setInitialIndex(match < 0 ? openingIndex(items, initialIndex, event.key) : match);
          }
        }}>
        {children}
        {!sideFallback && <Icon name="chevron-down" size={10} />}
      </button>
      {button && Popup && (
        <Popup sideFallback={sideFallback} initialIndex={initialIndex} label={label} button={button} popup={popup} onClose={() => setButton(null)}
          continueTyping={key => typed.current.text && typed.current.until > performance.now() ? typeAhead(key) : -1}
          items={items.map((item) => ({ ...item, pick: () => onAction(item.action) }))} />
      )}
    </>
  );
}
