const HEIGHT_KEY = "grooviq.notesHeight";
export type HeightRange = Readonly<{ min: number; max: number }>;

/** Store only an explicit resize. Fitting a short window or maximizing the editor
 * must never replace a taller preference from another window. */
export function readEditorHeight(read = () => window.localStorage.getItem(HEIGHT_KEY)) {
  try {
    const raw = read();
    if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
    const height = Number(raw);
    return Number.isSafeInteger(height) ? height : null;
  } catch {
    return null;
  }
}

export function rememberEditorHeight(height: number, write = (value: string) => window.localStorage.setItem(HEIGHT_KEY, value)) {
  if (!Number.isSafeInteger(height) || height < 1) return false;
  try {
    write(String(height));
    return true;
  } catch {
    return false;
  }
}

export function draggedHeight(range: HeightRange, start: number, delta: number) {
  return Math.max(range.min, Math.min(range.max, Math.round(start + delta)));
}

export function heightKey(range: HeightRange, current: number, key: string, shift: boolean) {
  switch (key) {
    case "ArrowUp": return draggedHeight(range, current, shift ? -10 : -1);
    case "ArrowDown": return draggedHeight(range, current, shift ? 10 : 1);
    case "Home": return range.min;
    case "End": return range.max;
    default: return null;
  }
}
