import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Popover as Base } from "@base-ui/react/popover";
import { AnchoredPanel } from "../kit/AnchoredPanel";
import { stepListPicker, type ListPickerAction, type ListPickerAlign, type ListPickerOption, type ListPickerState } from "./listPickerState";
import "./listPicker.css";

type Props = {
  label: string;
  options: readonly ListPickerOption[];
  value: string | null;
  placeholder: string;
  onCommit: (id: string) => void;
  disabled?: boolean;
  reason?: string;
  className?: string;
  align?: ListPickerAlign;
};

// Leave Space to the app's playback shortcut while the listbox is closed.
const openingKeys = ["Enter", "ArrowDown", "ArrowUp"];

function listAction(event: KeyboardEvent<HTMLDivElement>): ListPickerAction | undefined {
  switch (event.key) {
    case "ArrowDown": return { type: "move", direction: 1 };
    case "ArrowUp": return { type: "move", direction: -1 };
    case "Home": return { type: "edge", fromEnd: false };
    case "End": return { type: "edge", fromEnd: true };
    case "Enter":
    case " ": return { type: "choose" };
    default:
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey && !event.nativeEvent.isComposing) {
        return { type: "search", key: event.key };
      }
  }
}

// Scroll only the list, even when it opens inside another scroller. The available
// height can shrink after the first measurement or while the window resizes.
function reveal(row: HTMLDivElement | null) {
  const list = row?.parentElement;
  if (!row || !list) return;
  const scroll = () => {
    const top = list.getBoundingClientRect().top + list.clientTop;
    const bottom = top + list.clientHeight;
    const active = row.getBoundingClientRect();
    if (active.top < top) list.scrollTop += Math.floor(active.top - top);
    else if (active.bottom > bottom) list.scrollTop += Math.ceil(active.bottom - bottom);
  };
  scroll();
  const observer = new ResizeObserver(scroll);
  observer.observe(list);
  return () => observer.disconnect();
}

/** A controlled single-choice button with an independent, temporary listbox highlight. */
export function ListPicker({ label, options, value, placeholder, onCommit, disabled, reason, className, align }: Props) {
  const listId = useId();
  const reasonId = `${listId}-reason`;
  const trigger = useRef<HTMLButtonElement>(null);
  const layer = useRef<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  // The next key can arrive before Base UI's initial focus frame in WebKit.
  const focusList = useCallback((list: HTMLDivElement | null) => {
    popup.current = list;
    list?.focus({ preventScroll: true });
  }, []);
  const [state, setState] = useState<ListPickerState>(null);
  const open = state !== null;
  const activeIndex = state?.highlight?.index;
  const displayedName = options.find((option) => option.id === value)?.name ?? placeholder;
  const description = disabled ? reason : undefined;
  const tip = disabled ? description : displayedName;
  const stripOutput = className === "mx-route-choice";

  if (state) {
    const reconciled = stepListPicker(state, { type: "options" }, options, value).state;
    if (reconciled !== state) setState(reconciled);
  }

  useLayoutEffect(() => {
    if (!disabled || !open) return;
    if (document.activeElement === popup.current) trigger.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Return focus before hiding a newly disabled list.
    setState(null);
  }, [disabled, open]);

  function act(action: ListPickerAction) {
    if (disabled) return;
    if (action.type === "open") layer.current = trigger.current?.parentElement ?? null;
    const result = stepListPicker(state, action, options, value);
    setState(result.state);
    if (open && !result.state && action.type !== "blur") trigger.current?.focus({ preventScroll: true });
    if (result.commit !== null) onCommit(result.commit);
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className ? `list-picker ${className}` : "list-picker"}
        aria-label={`${label}: ${displayedName}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-disabled={disabled || undefined}
        aria-describedby={description ? reasonId : undefined}
        title={stripOutput ? tip : undefined}
        data-tooltip={stripOutput ? undefined : tip}
        onPointerDown={(event) => {
          if (open && event.button === 0) event.preventDefault();
        }}
        onClick={() => act({ type: open ? "dismiss" : "open" })}
        onKeyDown={(event) => {
          if (!openingKeys.includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) act({ type: "open", fromEnd: event.key === "ArrowUp" });
        }}
      >
        <span className="list-picker-value">{displayedName}</span>
        <span className="list-picker-chevron" aria-hidden="true" />
      </button>
      {description && <span id={reasonId} hidden>{description}</span>}
      {open && <AnchoredPanel trigger={trigger} anchor={trigger} container={layer} align={align ?? "start"}
        className="list-picker-position" collisionAvoidance={{ align: "shift", fallbackAxisSide: "none" }}
        onDismiss={escape => act({ type: escape ? "dismiss" : "blur" })}>
        <Base.Popup
          ref={focusList}
          initialFocus={false}
          finalFocus={false}
          id={listId}
          className="list-picker-popup"
          role="listbox"
          aria-label={label}
          aria-activedescendant={activeIndex === undefined ? undefined : `${listId}-${activeIndex}`}
          tabIndex={-1}
          onBlur={() => act({ type: "blur" })}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              // Let the browser or the surrounding dialog step from the trigger.
              if (event.shiftKey) { event.preventDefault(); event.stopPropagation(); }
              act({ type: "dismiss" });
              return;
            }
            const action = listAction(event);
            if (!action) return;
            event.preventDefault();
            event.stopPropagation();
            if (action.type !== "choose" || !event.repeat) act(action);
          }}
        >
          {options.map((option, index) => {
            const optionId = `${listId}-${index}`;
            return (
              <div
                key={option.id}
                ref={index === activeIndex ? reveal : undefined}
                id={optionId}
                className="list-picker-option"
                role="option"
                aria-label={option.name}
                aria-describedby={option.description ? `${optionId}-description` : undefined}
                aria-selected={option.id === value}
                aria-disabled={option.disabled || undefined}
                data-active={index === activeIndex || undefined}
                onPointerMove={(event) => {
                  if (event.pointerType !== "touch" && !option.disabled && index !== activeIndex) {
                    act({ type: "hover", id: option.id });
                  }
                }}
                onMouseDown={(event) => {
                  // The listbox keeps focus through the pointer's click.
                  if (event.button === 0) event.preventDefault();
                }}
                onClick={() => act({ type: "choose", id: option.id })}
              >
                <span>{option.name}</span>
                {option.description && <span id={`${optionId}-description`} className="list-picker-description">{option.description}</span>}
              </div>
            );
          })}
        </Base.Popup>
      </AnchoredPanel>}
    </>
  );
}
