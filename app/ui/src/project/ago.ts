/** "just now", "12 s ago", "3 min ago", "2 h ago". */
export function formatAgo(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

/** The log records seconds so two events in the same minute stay distinguishable. */
export function localTime(atMs: number): string {
  return new Date(atMs).toLocaleTimeString(undefined, { timeStyle: "medium" });
}

/** Autosave timestamps are Unix seconds and may be from an earlier day. */
export function formatClock(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
