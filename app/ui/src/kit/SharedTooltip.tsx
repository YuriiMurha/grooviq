import { useEffect, useState } from "react";

type Tip = typeof import("./TooltipPopup").default;

/** Document delegation covers portals too. A pending hover never re-renders the app. */
export function SharedTooltip() {
  const [tip, setTip] = useState<{ anchor: HTMLElement; Popup: Tip } | null>(null);
  useEffect(() => {
    let visible = false;
    let pending: HTMLElement | null = null;
    let timer: number | undefined;
    function hide() {
      if (!pending) return;
      pending = null;
      clearTimeout(timer);
      if (visible) setTip(null);
      visible = false;
    }
    function hover(event: PointerEvent) {
      if (event.buttons || event.pointerType === "touch" || !(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLElement>("[data-tooltip]");
      if (pending === anchor) return;
      hide();
      if (!anchor) return;
      pending = anchor;
      timer = window.setTimeout(() => {
        void import("./TooltipPopup").then(({ default: Popup }) => {
          if (pending === anchor && anchor.isConnected && !document.querySelector('[role="menu"], [aria-haspopup="menu"][aria-expanded="true"], [aria-haspopup="listbox"][aria-expanded="true"]')) {
            visible = true;
            setTip({ anchor, Popup });
          }
        }, () => { if (pending === anchor) hide(); });
      }, 500);
    }
    function leave(event: PointerEvent) {
      if (!(event.relatedTarget instanceof Node && pending?.contains(event.relatedTarget))) hide();
    }
    document.addEventListener("pointerover", hover);
    document.addEventListener("pointerout", leave);
    window.addEventListener("blur", hide);
    window.addEventListener("pointerdown", hide, true);
    window.addEventListener("keydown", hide, true);
    window.addEventListener("scroll", hide, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", hover);
      document.removeEventListener("pointerout", leave);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pointerdown", hide, true);
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("scroll", hide, true);
    };
  }, []);
  return tip ? <tip.Popup anchor={tip.anchor} /> : null;
}
