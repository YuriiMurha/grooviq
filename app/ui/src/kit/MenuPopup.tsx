import { Menu as Base } from "@base-ui/react/menu";
import type { RefObject } from "react";
import { Icon } from "./icons";
import type { MenuEntry } from "./Menu";
import "./menu.css";

interface Props {
  label: string;
  button: HTMLButtonElement;
  popup: RefObject<HTMLDivElement | null>;
  initialIndex: number;
  items: (MenuEntry<string> & { pick: () => void })[];
  onClose: () => void;
}

export default function MenuPopup({ label, button, popup, initialIndex, items, onClose }: Props) {
  // A body portal would sit behind a native dialog and outside the toolbar.
  const layer = button.closest<HTMLDialogElement>("dialog[open]") ?? button.parentElement;
  return (
    <Base.Root open modal={false} onOpenChange={(open, details) => {
      if (open || button.contains(details.event.target as Node)) return;
      onClose();
    }}>
      <Base.Portal container={layer}>
        <Base.Positioner anchor={button} className="kit-menu-position" positionMethod="fixed" align="start" sideOffset={6}>
          <Base.Popup ref={popup} className="menu kit-menu" aria-label={label} finalFocus={false}>
            {items.map((item, index) => (
              <Base.Item key={item.action} className="menu-item" label={item.label}
                ref={index === initialIndex ? focusFirst : undefined} disabled={item.disabled}
                role={item.checked ? (item.checked.kind === "radio" ? "menuitemradio" : "menuitemcheckbox") : "menuitem"}
                aria-checked={item.checked?.value}
                data-hint={item.hint}
                onKeyDown={(event) => {
                  // The opening key may still be down when the first item takes focus.
                  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
                    event.preventBaseUIHandler();
                    event.preventDefault();
                  }
                }}
                onClick={() => {
                  button.focus({ preventScroll: true });
                  item.pick();
                }}>
                <Icon name={item.checked?.value ? "check" : item.icon} />
                <span>{item.label}</span>
                {item.shortcut && <kbd aria-hidden>{item.shortcut}</kbd>}
              </Base.Item>
            ))}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}

// Let Base UI register the items before focus sets the navigation index.
// Otherwise the first ArrowDown lands on the already focused first item.
function focusFirst(item: HTMLElement | null) {
  if (item) queueMicrotask(() => item.focus({ preventScroll: true }));
}
