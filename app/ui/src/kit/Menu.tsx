import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  disabled?: boolean;
  checked?: { kind: "radio" | "checkbox"; value: boolean };
}

interface Props<Action extends string> {
  label: string;
  triggerClass: string;
  title: string;
  hint?: string;
  children: ReactNode;
  items: readonly MenuEntry<Action>[];
  onAction: (action: Action) => void;
  onError?: (message: string) => void;
}

export function Menu<Action extends string>({ label, triggerClass, title, hint, children, items, onAction, onError }: Props<Action>) {
  const popup = useRef<HTMLDivElement>(null);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);

  const [Popup, setPopup] = useState<Popup | null>(null);
  const [initialIndex, setInitialIndex] = useState(0);

  useEffect(() => {
    if (Popup) return;
    let cancelled = false;
    const load = () => {
      loadPopup().then((component) => {
        if (!cancelled) setPopup(() => component);
      }, () => {
        // A failed idle load is silent. Only a press should show a warning.
        if (cancelled || !button) return;
        setButton(null);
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

  function open(trigger: HTMLButtonElement, index = 0) {
    setInitialIndex(index);
    setButton(trigger);
  }

  // The first press may still be loading the popup. Dismiss synchronously so
  // a late import cannot reopen it or pass Escape to the surrounding dialog.
  useLayoutEffect(() => {
    if (!button) return;
    const trigger = button;
    function dismiss(event: KeyboardEvent) {
      const backToTrigger = event.key === "Tab" && event.shiftKey && popup.current?.contains(event.target as Node);
      if (event.isComposing || (event.key !== "Escape" && !backToTrigger)) return;
      event.preventDefault();
      event.stopPropagation();
      setButton(null);
      trigger.focus();
    }
    function outside(event: PointerEvent) {
      if (!trigger.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) {
        setButton(null);
      }
    }
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("pointerdown", outside, true);
    };
  }, [button]);

  return (
    <>
      <button type="button" className={triggerClass} title={title} data-hint={hint}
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
          } else setInitialIndex(openingIndex(items, initialIndex, event.key));
        }}>
        {children}
        <Icon name="chevron-down" size={10} />
      </button>
      {button && Popup && (
        <Popup initialIndex={initialIndex} label={label} button={button} popup={popup} onClose={() => setButton(null)}
          items={items.map((item) => ({ ...item, pick: () => onAction(item.action) }))} />
      )}
    </>
  );
}
