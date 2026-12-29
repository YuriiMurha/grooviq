type Failure = (error: unknown, on: boolean) => void;

/** Closing Settings can race a pending start. Serialize the two commands
 * and keep the latest intent, even if a stale live frame arrives between them. */
export function toneSwitch(
  send: (on: boolean) => Promise<void>,
  show: (on: boolean) => void,
) {
  let requested = false;
  let pending: Promise<void> | null = null;
  const set = (on: boolean, failed: Failure) => {
    if (requested === on) return pending;
    requested = on;
    show(on);
    const command: Promise<void> = (pending ?? Promise.resolve()).then(() => send(on))
      .catch(error => {
        if (command !== pending) return;
        requested = !on;
        show(requested);
        failed(error, on);
      }).finally(() => { if (pending === command) pending = null; });
    pending = command;
    return command;
  };
  return {
    toggle: (failed: Failure) => set(!requested, failed),
    stop: (failed: Failure) => set(false, failed),
    // A guard stop can turn a tone off. Only an explicit press can start one.
    observe(on: boolean) {
      if (!pending && !on && requested) { requested = false; show(false); }
    },
  };
}
