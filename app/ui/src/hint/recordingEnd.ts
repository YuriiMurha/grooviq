import { patternList, settlePattern } from "../api/patterns";

const pendingNotes = "Recording stopped. The final notes are still pending. Check the pattern before editing.";

/** An outstanding read can be abandoned. A settle already sent to native
 * code can still disarm recording, so a new take must wait for its answer. */
export class RecordingEnd {
  private sent?: Promise<void>;

  waitForSent() { return this.sent; }

  private async settle(signal: AbortSignal) {
    const base = await patternList();
    signal.throwIfAborted();
    const command = settlePattern(base, signal);
    this.sent = command.then(() => {}, () => {});
    try {
      const reply = await command;
      if (reply.status === "refused") throw new Error(pendingNotes);
      return reply.state.view;
    } finally {
      this.sent = undefined;
    }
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
