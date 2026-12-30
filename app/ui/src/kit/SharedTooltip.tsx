import { useEffect, useState, type RefObject } from "react";

type Tip = typeof import("./TooltipPopup").default;

/** Delegate from the list. A hundred rows still have just one timer and one floating anchor. */
export function SharedTooltip({ root, disabled }: { root: RefObject<HTMLElement | null>; disabled: boolean }) {
  const [tip, setTip] = useState<{ anchor: HTMLElement; Popup: Tip } | null>(null);
  useEffect(() => {
    const list = root.current;
    if (!list || disabled) return;
    let pending: HTMLElement | null = null;
    let timer: number | undefined;
    function hide() {
      if (!pending) return;
      pending = null;
      clearTimeout(timer);
      setTip(null);
    }
    function hover(event: PointerEvent) {
      if (event.buttons || event.pointerType === "touch") return;
      const anchor = (event.target as Element).closest<HTMLElement>("[data-tooltip]");
      if (pending === anchor) return;
      hide();
      if (!anchor) return;
      pending = anchor;
      timer = window.setTimeout(() => {
        void import("./TooltipPopup").then(({ default: Popup }) => {
          if (pending === anchor && anchor.isConnected && !document.querySelector('[role="menu"], [aria-haspopup="menu"][aria-expanded="true"]')) {
            setTip({ anchor, Popup });
          }
        }, hide);
      }, 500);
    }
    function leave(event: PointerEvent) {
      if (!(event.relatedTarget instanceof Node && pending?.contains(event.relatedTarget))) hide();
    }
    list.addEventListener("pointerover", hover);
    list.addEventListener("pointerout", leave);
    window.addEventListener("blur", hide);
    window.addEventListener("pointerdown", hide, true);
    window.addEventListener("keydown", hide, true);
    window.addEventListener("scroll", hide, true);
    return () => {
      hide();
      list.removeEventListener("pointerover", hover);
      list.removeEventListener("pointerout", leave);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pointerdown", hide, true);
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("scroll", hide, true);
    };
  }, [root, disabled]);
  return !disabled && tip ? <tip.Popup anchor={tip.anchor} /> : null;
}
