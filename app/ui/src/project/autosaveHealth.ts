import type { AutosaveStatus } from "../api/project";

/** A startup reply can arrive after newer success or failure events. Disabled is fixed for
 * the window. A manual save tells us nothing about the health of automatic backups. */
export function autosaveHealth(publish: (status: AutosaveStatus) => void, announce: (message: string) => void) {
  let state: AutosaveStatus = { disabled: null, failure: null };
  let live = false;
  const announced = new Set<string>();
  const update = (next: AutosaveStatus) => {
    if (state.disabled === next.disabled && state.failure === next.failure) return;
    state = next;
    publish(next);
    for (const message of [next.disabled, next.failure]) {
      if (message && !announced.has(message)) {
        announced.add(message);
        announce(message);
      }
    }
  };

  return {
    initial(status: AutosaveStatus) {
      update({ disabled: status.disabled, failure: live ? state.failure : status.failure });
    },
    failed(message: string) {
      live = true;
      update({ ...state, failure: message });
    },
    succeeded() {
      live = true;
      announced.clear();
      if (state.disabled) announced.add(state.disabled);
      update({ ...state, failure: null });
    },
  };
}
