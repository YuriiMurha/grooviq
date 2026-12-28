/** Fit a prefix of whole groups. More itself needs room only on overflow. */
export function visibleTools(width: number, groups: readonly number[], gap: number, more: number) {
  const total = groups.reduce((sum, w) => sum + w, 0) + Math.max(0, groups.length - 1) * gap;
  if (total <= width) return groups.length;
  let used = more;
  for (const [index, group] of groups.entries()) {
    used += gap + group;
    if (used > width) return index;
  }
  return groups.length;
}
