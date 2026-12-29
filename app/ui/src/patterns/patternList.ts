/** Move within the displayed order. Pattern ids may have gaps after edits. */
export function patternRow(key: string, count: number, current: number): number | null {
  if (count < 1) return null;
  switch (key) {
    case "ArrowUp": return current < 0 ? count - 1 : Math.max(0, current - 1);
    case "ArrowDown": return Math.min(current + 1, count - 1);
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}
