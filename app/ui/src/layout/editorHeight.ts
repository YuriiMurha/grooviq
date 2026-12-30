const HEIGHT_KEY = "grooviq.notesHeight";
export type SizeRange = Readonly<{ min: number; max: number }>;

/** Store only an explicit resize. Fitting the current window must not change the preference. */
export function readSize(read: () => string | null) {
  try {
    const raw = read();
    if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
    const size = Number(raw);
    return Number.isSafeInteger(size) ? size : null;
  } catch {
    return null;
  }
}

export function rememberSize(size: number, write: (value: string) => void) {
  if (!Number.isSafeInteger(size) || size < 1) return false;
  try {
    write(String(size));
    return true;
  } catch {
    return false;
  }
}

export const readEditorHeight = () => readSize(() => localStorage.getItem(HEIGHT_KEY));
export const rememberEditorHeight = (height: number) => rememberSize(height, value => localStorage.setItem(HEIGHT_KEY, value));

export function draggedSize(range: SizeRange, start: number, delta: number) {
  return Math.max(range.min, Math.min(range.max, Math.round(start + delta)));
}

export const browserMinimum = 240;

export function browserWidth(viewport: number, saved: number) {
  // Reserve the channel controls with the menu button, 16 minimum-width steps and a classic scrollbar.
  const max = Math.max(browserMinimum, Math.min(400, Math.floor(viewport / 3), viewport - 788));
  const range = { min: browserMinimum, max };
  const fit = (position: number) => draggedSize(range, position, 0);
  return { range, fit, shouldSave: (next: number) => fit(next) !== fit(saved) };
}

export function resizeKey(range: SizeRange, current: number, key: string, shift: boolean, axis: "clientX" | "clientY") {
  switch (key) {
    case axis === "clientX" ? "ArrowLeft" : "ArrowUp": return draggedSize(range, current, shift ? -10 : -1);
    case axis === "clientX" ? "ArrowRight" : "ArrowDown": return draggedSize(range, current, shift ? 10 : 1);
    case "Home": return range.min;
    case "End": return range.max;
    default: return null;
  }
}
