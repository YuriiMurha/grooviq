import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Icon } from "../kit/icons";
import { finishAdjustments } from "../project/pending";
import { historyDragActive } from "../project/noteHistory";
import { isProjectReplacing } from "../project/replacement";
import { modalIsOpen, modShortcut, shortcutLabel } from "../project/shortcuts";
import { bindingFor } from "./bindings";
import type { Result } from "./catalogue";
import "./button.css";

type Sheet = typeof import("./FindSheet").default;

let ring: ReturnType<typeof setTimeout> | undefined;
function pointAt(target: HTMLElement | null) {
  if (!target) return;
  document.querySelector(".find-ring")?.classList.remove("find-ring");
  clearTimeout(ring);
  target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  target.classList.add("find-ring");
  ring = setTimeout(() => target.classList.remove("find-ring"), 1500);
}

export function FindButton({ onError }: { onError: (message: string) => void }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const heldEnter = useRef(false);
  const [Sheet, setSheet] = useState<Sheet | null>(null);

  function restoreFocus(back: HTMLElement | null, anchor?: HTMLElement | null) {
    for (const target of [back, anchor, trigger.current]) {
      if (document.activeElement && document.activeElement !== document.body) return;
      if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true });
    }
  }
  function close(restore = true) {
    const back = origin.current;
    origin.current = null;
    flushSync(() => setSheet(null));
    if (restore) restoreFocus(back);
    return back;
  }
  function blocked() {
    if (modalIsOpen() || historyDragActive() || isProjectReplacing()) return true;
    const reason = document.querySelector<HTMLElement>("[data-find-blocked]")?.dataset.findBlocked;
    if (reason) onError(reason);
    return !!reason;
  }
  function open() {
    if (origin.current || blocked()) return;
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
    origin.current = back;
    import("./FindSheet").then(module => {
      if (!origin.current) return;
      if (blocked()) { origin.current = null; return; }
      finishAdjustments();
      setSheet(() => module.default);
    }, () => {
      if (!origin.current) return;
      close();
      onError("Couldn’t open Find anything. Try again.");
    });
  }
  useLayoutEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      // Enter can transfer focus to a menu before the key is released.
      if (event.key === "Enter") {
        if (!event.repeat) heldEnter.current = !!origin.current;
        else if (heldEnter.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      } else if (event.key === "Escape" && origin.current) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      } else if (modShortcut(event, navigator.platform) === "find") {
        event.preventDefault();
        if (!event.repeat) open();
      }
    }
    const release = (event: KeyboardEvent | FocusEvent) => {
      if (event.type === "blur" || ("key" in event && event.key === "Enter")) heldEnter.current = false;
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", release, true);
      window.removeEventListener("blur", release);
    };
  });
  function pick(item: Result, reveal: boolean) {
    const binding = bindingFor(item.id);
    if (!binding || item.target !== binding.target || (binding.label !== undefined && binding.label !== item.label) || binding.disabled !== item.disabled) return false;
    if (reveal ? !item.canReveal || !binding.anchor() : item.disabled) return false;
    const back = close(false);
    if (blocked()) { restoreFocus(back); return false; }
    if (reveal && binding.revealWhenReady) binding.revealWhenReady(pointAt);
    else if (reveal || binding.locateOnly) {
      flushSync(() => binding.reveal?.());
      pointAt((bindingFor(item.id) ?? binding).anchor());
    } else {
      // A command can open a modal that immediately remembers its return target.
      restoreFocus(back, binding.anchor());
      binding.run();
    }
    queueMicrotask(() => restoreFocus(back, bindingFor(item.id)?.anchor()));
    return true;
  }
  const shortcut = shortcutLabel("find", navigator.platform);
  return <>
    <button ref={trigger} type="button" className="find-button" aria-label="Find anything"
      title={`Find anything (${shortcut})`} aria-haspopup="dialog" data-hint="Find a tool or action and see where it lives."
      onMouseDown={event => event.preventDefault()} onClick={open}>
      <Icon name="search" /><span>Find anything</span><kbd>{shortcut}</kbd>
    </button>
    {Sheet && <Sheet close={close} pick={pick} error={onError} />}
  </>;
}
