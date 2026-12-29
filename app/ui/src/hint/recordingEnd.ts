import { settlePattern } from "../api/patterns";

/** Record Off has already succeeded. Limit even a stalled IPC read and stop
 * its continuation before the next queued Record On is allowed to start. */
export async function recordingEnd() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Recording stopped. The final notes are still pending. Check the pattern before editing."));
    }, 2000);
  });
  try {
    const reply = await Promise.race([settlePattern(undefined, controller.signal), timeout]);
    if (reply.status === "refused") throw new Error(reply.message);
    return reply.state.view;
  } finally {
    clearTimeout(timer);
  }
}
