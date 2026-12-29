import { hasPendingInput, hasProjectDraft, observePendingInput, type ProjectCommandQueue } from "./pending";
import type { ProjectView } from "../api/project";

/** A project replacement clears the shell's flag. A dirty session already holds Quit. */
export function observeExitInput(queue: ProjectCommandQueue, view: () => Pick<ProjectView, "dirty" | "generation"> | null,
  send: (generation: number, pending: boolean) => void) {
  let generation: number | undefined;
  let sent = false;
  let stopped = false;
  const publish = (next: boolean) => {
    if (generation === undefined || sent === next) return;
    sent = next;
    send(generation, next);
  };
  const pending = () => hasPendingInput() || queue.hasMutations() || hasProjectDraft();
  const refresh = () => {
    const current = view();
    if (!current || stopped) return;
    if (generation !== current.generation) {
      generation = current.generation;
      sent = false;
    }
    if (current.dirty) return;
    if (pending()) publish(true);
    else if (sent) {
      // Key release unregisters the adjustment just before it queues the edit.
      queueMicrotask(() => {
        const latest = view();
        if (!stopped && latest && latest.generation === generation && !latest.dirty && !pending()) publish(false);
      });
    }
  };
  const off = observePendingInput(refresh);
  refresh();
  return { refresh, stop: () => { stopped = true; off(); } };
}
