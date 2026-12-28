/** Navigation sent to the trigger while its first popup is still loading. */
export function openingIndex(items: readonly { label: string }[], current: number, key: string): number {
  const count = items.length;
  if (!count) return 0;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return (current + 1) % count;
  if (key === "ArrowUp") return (current + count - 1) % count;
  if (key.length === 1) {
    const index = items.findIndex((item) => item.label.toLowerCase().startsWith(key.toLowerCase()));
    if (index >= 0) return index;
  }
  return current;
}
