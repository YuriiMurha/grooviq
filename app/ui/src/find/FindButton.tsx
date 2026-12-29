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
function pointAt(id: string) {
  const target = bindingFor(id)?.anchor();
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
  const [Sheet, setSheet] = useState<Sheet | null>(null);

  function close(restore = true) {
    const back = origin.current;
    origin.current = null;
    flushSync(() => setSheet(null));
    if (restore) (back?.isConnected && back !== document.body ? back : trigger.current)?.focus({ preventScroll: true });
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
      if (event.key === "Escape" && origin.current) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      } else if (modShortcut(event, navigator.platform) === "find") {
        event.preventDefault();
        if (!event.repeat) open();
      }
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  function pick(item: Result, reveal: boolean) {
    const binding = bindingFor(item.id);
    if (!binding || (binding.label && binding.label !== item.label) || (reveal ? !item.canReveal : item.disabled || binding.disabled)) return;
    close(false);
    if (blocked()) return;
    if (reveal) {
      flushSync(() => binding.reveal?.());
      pointAt(item.id);
    } else binding.run();
  }
  const shortcut = shortcutLabel("find", navigator.platform);
  return <>
    <button ref={trigger} type="button" className="find-button" aria-label="Find anything"
      title={`Find anything (${shortcut})`} aria-haspopup="dialog" data-hint="Find a tool or action and see where it lives."
      onMouseDown={event => event.preventDefault()} onClick={open}>
      <Icon name="search" /><span>Find anything</span><kbd>{shortcut}</kbd>
    </button>
    {Sheet && <Sheet close={close} pick={pick} />}
  </>;
}
