import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { compactHint } from "./compactHint";
import { UndoButton, type UndoProps } from "./UndoButton";

/** What the bar says when nothing under the pointer or focus has a hint. */
const idleSubject = "Point at anything";
export const HINT_IDLE = idleSubject + " to see what it does.";

const HINTED = "[data-hint]";

function hintOf(el: Element | null): string | null {
  return el?.getAttribute("data-hint") ?? null;
}

function closestHinted(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(HINTED) : null;
}

/** The line at the bottom: the `data-hint` of the closest element under the pointer, else of
 * the focused one. Elements may rewrite their hint while the pointer is over them, so it is
 * read again on every pointer move and whenever any `data-hint` changes. */
export function HintBar({ history }: { history?: UndoProps }) {
  const [text, setText] = useState(HINT_IDLE);
  const [name, setName] = useState("");
  const [rackControl, setRackControl] = useState("");
  const [dialog, setDialog] = useState<Element | null>(null);

  useEffect(() => {
    let hovered: Element | null = null;
    let focused: Element | null = null;

    const show = () => {
      // A removed element has no hint any more.
      if (hovered && !hovered.isConnected) hovered = null;
      if (focused && !focused.isConnected) focused = null;
      const target = hintOf(hovered) ? hovered : focused;
      setText(hintOf(target) ?? HINT_IDLE);
      setName(target?.matches("[data-param]") ? target.getAttribute("aria-label") ?? "" : "");
      setRackControl(target?.matches(".channel-row .knob") ? target.getAttribute("aria-label") ?? "" : "");
      setDialog(target?.closest("dialog[open]") ?? null);
    };
    const track = (e: Event) => {
      hovered = closestHinted(e.target);
      show();
    };
    const leave = (e: PointerEvent) => {
      // Out of the window entirely: there is no pointer to follow.
      if (e.relatedTarget === null) {
        hovered = null;
        show();
      }
    };
    const focusIn = (e: FocusEvent) => {
      focused = closestHinted(e.target);
      // A focused waiting step may be the only visible place to identify the sound.
      if (focused?.closest("dialog[open], button[data-waiting-step]") ||
        (e.target instanceof Element && e.target.matches(":focus-visible"))) hovered = null;
      show();
    };
    const focusOut = () => {
      focused = null;
      show();
    };
    const observer = new MutationObserver(show);

    document.addEventListener("pointerover", track);
    document.addEventListener("pointermove", track);
    document.addEventListener("pointerout", leave);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("focusout", focusOut);
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-hint"],
    });
    // Something may already hold focus.
    focused = closestHinted(document.activeElement);
    show();

    return () => {
      document.removeEventListener("pointerover", track);
      document.removeEventListener("pointermove", track);
      document.removeEventListener("pointerout", leave);
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("focusout", focusOut);
      observer.disconnect();
    };
  }, []);

  const compact = history && compactHint(text, name, rackControl);
  return (
    <footer className="hintbar">
      <div className="hint-copy" role="group" aria-label="Hint">
        <span className="hint-full">{text === HINT_IDLE
          ? <><strong>{idleSubject}</strong>{HINT_IDLE.slice(idleSubject.length)}</>
          : <>{name && !text.startsWith(name) && <strong>{name}. </strong>}{text}</>}</span>
        {compact?.short && <span className="hint-short" aria-hidden>{compact.short}</span>}
        {compact && <span className="hint-narrow" aria-hidden>{compact.narrow}</span>}
      </div>
      {dialog && text !== HINT_IDLE && createPortal(<div className="dialog-hint">{text}</div>, dialog)}
      {history && <UndoButton {...history} />}
    </footer>
  );
}
