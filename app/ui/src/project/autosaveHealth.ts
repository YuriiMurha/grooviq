import type { AutosaveStatus } from "../api/project";

/** A clean project needs no backup. Keep the failure for the next edit, since only
 * a successful automatic backup tells us the problem is over. */
export function autosaveProblem(status: AutosaveStatus, dirty: boolean): string | null {
  return status.disabled ?? (dirty ? status.failure : null);
}

/** A startup reply can arrive after newer success or failure events. */
export function autosaveHealth(publish: (status: AutosaveStatus) => void, announce: (message: string) => void) {
  let current: string | null = null;
  let live = false;
  const announced = new Set<string>();
  const update = (next: AutosaveStatus) => {
    const message = next.disabled ?? next.failure;
    if (current === message) return;
    current = message;
    publish(next);
    if (message && !announced.has(message)) {
      announced.add(message);
      announce(message);
    }
  };

  return {
    initial(status: AutosaveStatus) {
      if (!live) update(status);
    },
    failed(message: string) {
      live = true;
      update({ disabled: null, failure: message });
    },
    succeeded() {
      live = true;
      announced.clear();
      update({ disabled: null, failure: null });
    },
  };
}
