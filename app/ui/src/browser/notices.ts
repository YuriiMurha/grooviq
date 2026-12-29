export type Notice = { text: string; token?: string; pending?: boolean };

export function soundNotices() {
  let current: Notice | null = null;
  const listeners = new Set<() => void>();
  function show(notice: Notice | null) {
    current = notice;
    for (const listener of listeners) listener();
  }
  return {
    show,
    hide: (notice: Notice) => { if (notice === current) show(null); },
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// A background tab may suspend timers. Never charge the whole gap on resume.
export function noticeLifetime(visible: () => boolean, expire: () => void) {
  let remaining = 5000;
  let previous = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    if (visible()) remaining -= Math.min(100, now - previous);
    previous = now;
    if (remaining <= 0) {
      clearInterval(timer);
      expire();
    }
  }, 100);
  return () => clearInterval(timer);
}
