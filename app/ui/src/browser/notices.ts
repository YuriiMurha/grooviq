export type NoticeSound = { root: number; id: string; name: string; swap?: string };
export type SoundResult = { kind: "added" | "refused" | "cancelled"; text: string; sound?: NoticeSound; token?: string };
type Notice = SoundResult | { kind: "hint"; text: string; token?: never };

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
  let refused: NoticeSound | undefined;

  function hide(notice: Notice) {
    if (pending === notice) pending = null;
    if (notice !== slot.snapshot()) return;
    refused = undefined;
    slot.show(pending);
  }

  function progress(text: string, signal?: AbortSignal) {
    const hint = { kind: "hint" as const, text };
    pending = hint;
    if (!slot.snapshot() || slot.snapshot()?.kind === "hint") slot.show(hint);
    const finish = () => {
      signal?.removeEventListener("abort", finish);
      hide(hint);
    };
    signal?.addEventListener("abort", finish, { once: true });
    return finish;
  }

  function show(next: SoundResult | null) {
    if (!next) pending = null;
    if (next?.kind !== "added") refused = next?.sound;
    else if (refused && refused.root === next.sound?.root && refused.id === next.sound.id) refused = undefined;
    else if (refused?.name) {
      const name = refused.name === next.sound?.name ? "the other " + refused.name : refused.name;
      const failure = refused.swap ? "Couldn’t swap the sound of " + refused.swap : "Couldn’t add " + name;
      slot.show({ ...next, text: next.text + " " + failure + "." });
      return;
    }
    slot.show(next);
  }
  return { ...slot, show, hide, progress };
}

// A background tab may suspend timers. Never charge the whole gap on resume.
export function noticeLifetime(visible: () => boolean, expire: () => void, duration = 5000) {
  let remaining = duration;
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
