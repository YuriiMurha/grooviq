import { Menu as Base } from "@base-ui/react/menu";
import { useId, useMemo, type ReactNode, type RefObject } from "react";
import { Icon } from "./icons";
import type { MenuEntry } from "./Menu";
import "./menu.css";

interface Props {
  label: string;
  heading?: string;
  notes?: readonly string[];
  button: HTMLElement;
  context?: boolean;
  continueTyping?: (key: string) => number;
  point?: { x: number; y: number };
  sideFallback?: boolean;
  popup: RefObject<HTMLDivElement | null>;
  initialIndex: number;
  items: (MenuEntry<string> & { pick: () => void })[];
  onClose: () => void;
}

export default function MenuPopup({ label, heading, notes, button, popup, initialIndex, items, onClose, point, context, sideFallback, continueTyping }: Props) {
  const notesId = useId();
  // A body portal would sit behind a native dialog and outside the toolbar.
  const layer = button.closest<HTMLDialogElement>("dialog[open]") ?? (context ? document.body : button.parentElement);
  const anchor = useMemo(() => point ? { getBoundingClientRect: () => new DOMRect(point.x, point.y) } : button, [point, button]);
  const groups: { label?: string; entries: ReactNode[] }[] = [];
  items.forEach((item, index) => {
    if (!index || item.group) groups.push({ label: item.group, entries: [] });
    groups[groups.length - 1].entries.push(
      <Base.Item key={item.action} aria-haspopup={item.dialog ? "dialog" : undefined} className="menu-item" label={item.label}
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
        {item.detail && <span className="kit-menu-detail">{item.detail}</span>}
        {item.shortcut && <kbd aria-hidden>{item.shortcut}</kbd>}
      </Base.Item>
    );
  });

  return (
    <Base.Root open modal={false} onOpenChange={(open, details) => {
      // useSurface already handles outside presses, including the trigger toggle.
      if (!open && details.reason !== "outside-press") onClose();
    }}>
      <Base.Portal container={layer}>
        <Base.Positioner anchor={anchor} className="kit-menu-position" positionMethod="fixed" align="start"
          sideOffset={point ? 0 : 6} collisionAvoidance={sideFallback || context ? { fallbackAxisSide: "end" } : undefined}>
          <Base.Popup ref={popup} className={`menu kit-menu${sideFallback ? " add-menu" : context ? " row-menu" : ""}`} aria-label={label} aria-describedby={notes?.length ? notesId : undefined} finalFocus={false}
            onContextMenu={event => event.preventDefault()}
            onKeyDownCapture={event => {
              if (event.key.length !== 1 || event.key === " " || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
              const next = continueTyping?.(event.key) ?? -1;
              if (next < 0) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.querySelectorAll<HTMLElement>(".menu-item")[next]?.focus();
            }}>
            {heading && <strong className="kit-menu-heading">{heading}</strong>}
            {groups.map(({ label, entries }) => label ? (
              <Base.Group key={label}>
                <Base.GroupLabel className="menu-label">{label}</Base.GroupLabel>
                {entries}
              </Base.Group>
            ) : entries)}
            {!!notes?.length && <div id={notesId} className="kit-menu-note">{notes.join(" ")}</div>}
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
