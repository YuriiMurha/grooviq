type Failure = (error: unknown, on: boolean) => void;

/** Closing Settings can race a pending start. Serialize the two commands
 * and keep the latest intent, even if a stale live frame arrives between them. */
export function toneSwitch(
  send: (on: boolean) => Promise<void>,
  show: (on: boolean) => void,
) {
  // Unknown until this page sends its first command or sees its first frame.
  let requested: boolean | null = null;
  let pending: Promise<void> | null = null;
  const set = (on: boolean, failed: Failure) => {
    if ((requested ?? false) === on) return pending;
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
    observe(on: boolean, failed: Failure) {
      // Reloading closes Settings but can leave the engine playing the old tone.
      if (requested === null) {
        requested = on;
        if (on) return set(false, failed);
      }
      // After startup only a guard stop can change the switch from a frame.
      if (!pending && !on && requested) { requested = false; show(false); }
    },
  };
}
