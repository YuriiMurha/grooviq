import { patternList, settlePattern } from "../api/patterns";
import type { ProjectStamp } from "../project/context";
import { isProjectTransitioning, observePendingInput } from "../project/pending";
import { isProjectReplacementPending, projectGeneration } from "../project/replacement";

const pendingNotes = "Recording stopped. The final notes are still pending. Check the pattern before editing.";

/** Save and pattern selection flush the session queue before settling recording.
 * A Record press must wait outside that queue, retaining what the button meant. */
export class RecordPresses {
  private latest?: { on: boolean };

  private listeners = new Set<() => void>();
  get = () => this.latest?.on;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private notify() { for (const listener of this.listeners) listener(); }

  async toggle(origin: ProjectStamp, shown: boolean, send: (on: boolean) => Promise<boolean>) {
    const on = !(this.latest?.on ?? shown);
    const press = this.latest = { on };
    this.notify();
    try {
      while (isProjectTransitioning()) {
        await new Promise<void>(resolve => {
          const off = observePendingInput(() => {
            off();
            // The picker publishes its settled view after releasing the transition.
            queueMicrotask(resolve);
          });
        });
      }
      if (!isProjectReplacementPending() && projectGeneration() === origin.replacements) await send(on);
    } finally {
      if (this.latest === press) {
        this.latest = undefined;
        this.notify();
      }
    }
  }
}

/** An outstanding read can be abandoned. A settle already sent to native
 * code can still disarm recording, so a new take must wait for its answer. */
export class RecordingEnd {
  private sent?: Promise<void>;

  waitForSent() { return this.sent; }

  private async settle(signal: AbortSignal) {
    const base = await patternList();
    const command = settlePattern(base, signal);
    // An abandoned read cannot replace the next take's in-flight settle.
    if (!signal.aborted) this.sent = command.then(() => {}, () => {});
    const reply = await command;
    if (reply.status === "refused") throw new Error(pendingNotes);
    return reply.state.view;
  }

  async finish() {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(pendingNotes));
      }, 2000);
    });
    try {
      return await Promise.race([this.settle(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
