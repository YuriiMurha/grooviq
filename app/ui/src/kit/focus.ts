export const FOCUSABLE = ":is(button, input, select, textarea, summary, a[href], [tabindex]):not(:disabled, [type=hidden], [tabindex='-1'])";

function tabStops(root: HTMLElement) {
  const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el =>
    el.tabIndex >= 0 && !el.closest("[hidden], [inert]") && el.getClientRects().length &&
    getComputedStyle(el).visibility === "visible");

  // Native radio groups share one stop. Custom groups already use roving tabindex.
  const radios = new Map<HTMLFormElement | null, Map<string, HTMLInputElement>>();
  for (const el of items) {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || !el.name) continue;
    const group = radios.get(el.form) ?? new Map<string, HTMLInputElement>();
    if (el.checked || !group.has(el.name)) group.set(el.name, el);
    radios.set(el.form, group);
  }
  return items.filter(el => !(el instanceof HTMLInputElement && el.type === "radio" && el.name)
    || radios.get(el.form)?.get(el.name) === el);
}

/** macOS WebKit can skip buttons even between two focusable fields. Only a
 * modal or device window wraps. Settings lets Tab leave through either end. */
export function moveTab(root: HTMLElement, event: Pick<KeyboardEvent, "key" | "shiftKey" | "defaultPrevented" | "preventDefault">, wrap: boolean) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const items = tabStops(root);
  if (event.shiftKey) items.reverse();
  // An open listbox owns focus but isn't itself a Tab stop.
  const active = document.activeElement;
  const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const next = active && root.contains(active) && active !== root
    ? items.find(el => active.compareDocumentPosition(el) & direction) : items[0];
  if (!wrap && !next) return;
  event.preventDefault();
  (next ?? items[0])?.focus();
}

/** A modal dialog is open: shortcuts, the typing keyboard and dropped files stand aside. */
export function modalIsOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector("[aria-modal='true']") !== null;
}
