import { useLayoutEffect, useRef, type KeyboardEventHandler, type ReactNode, type RefObject } from "react";
import { placePopup } from "../layout/listPickerState";

interface Props {
  anchor: RefObject<HTMLButtonElement | null> | { x: number; y: number };
  label: string;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}

export function RackMenu({ anchor, label, onKeyDown, children }: Props) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = popup.current!;
    const position = () => {
      const rect = "current" in anchor ? anchor.current?.getBoundingClientRect()
        : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
      if (!rect) return;
      const { clientWidth: width, clientHeight: height } = document.documentElement;
      const size = { width: menu.offsetWidth, height: menu.scrollHeight + menu.offsetHeight - menu.clientHeight };
      const placement = placePopup(rect, size, { width, height }, "current" in anchor ? {} : { gap: 0 });
      menu.style.left = `${placement.left}px`;
      menu.style.top = placement.top === undefined ? "" : `${placement.top}px`;
      menu.style.bottom = placement.bottom === undefined ? "" : `${placement.bottom}px`;
      menu.style.maxHeight = `${placement.maxHeight}px`;
    };
    const resize = () => {
      position();
      const active = document.activeElement;
      if (active && menu.contains(active)) active.scrollIntoView({ block: "nearest" });
    };
    position();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [anchor]);

  return (
    <div ref={popup} className={`menu ${"current" in anchor ? "add-menu" : "row-menu"}`} role="menu" aria-label={label} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}
