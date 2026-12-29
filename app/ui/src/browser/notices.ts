export type Notice = { text: string; token?: string; pending?: boolean; refusal?: string };

export function soundSlot<T>() {
  let current: T | null = null;
  const listeners = new Set<() => void>();
  function show(notice: T | null) {
    current = notice;
    for (const listener of listeners) listener();
  }
  return {
    show,
    hide: (notice: T) => { if (notice === current) show(null); },
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function soundNotices() {
  const slot = soundSlot<Notice>();
  let pending: Notice | null = null;
  return {
    ...slot,
    show(next: Notice | null) {
      const current = slot.snapshot();
      pending = next?.pending ? next : null;
      if (pending && current && !current.pending) return;
      // Only a success can inherit the last visible refusal. Never carry the
      // previous Undo token across an edit.
      const refusal = current?.refusal;
      if (next && !next.pending && !next.refusal && refusal) {
        slot.show({ ...next, text: next.text + " " + refusal, refusal });
      } else slot.show(next);
    },
    hide(notice: Notice) {
      if (pending === notice) pending = null;
      if (notice === slot.snapshot()) slot.show(pending);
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
