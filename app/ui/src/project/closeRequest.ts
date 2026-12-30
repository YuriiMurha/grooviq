import { settlePattern } from "../api/patterns";
import type { ProjectView } from "../api/project";
import { beginProjectTransition, finishAdjustments } from "./pending";

export async function settleForClose(
  signal: AbortSignal,
  settle: () => Promise<boolean>,
  adopt: (view: ProjectView) => void,
) {
  if (!await settle() || signal.aborted) return false;
  const reply = await settlePattern(undefined, signal);
  if (reply.status === "refused" || signal.aborted) return false;
  adopt(reply.state.view);
  return reply.state.view;
}

/** Only a confirmed clean result can bypass the question. A repeated close
 * supersedes the first check, so a late answer cannot override Cancel. */
export function closeRequests(
  busy: { current: boolean },
  settle: (signal: AbortSignal) => Promise<{ dirty: boolean } | false>,
  ask: () => void,
  leave: () => void,
) {
  let cancel: (() => void) | undefined;
  const request = (dirty: boolean, questionOpen: boolean) => {
    if (questionOpen) return;
    if (busy.current || dirty) {
      cancel?.();
      finishAdjustments();
      ask();
      return;
    }
    busy.current = true;
    const finish = beginProjectTransition();
    const controller = new AbortController();
    const done = (clean: boolean) => {
      if (controller.signal.aborted) return;
      cancel?.();
      if (clean) leave();
      else ask();
    };
    const timer = setTimeout(() => done(false), 2000);
    cancel = () => {
      cancel = undefined;
      clearTimeout(timer);
      controller.abort();
      finish();
      busy.current = false;
    };
    void settle(controller.signal).then(result => done(result !== false && !result.dirty), () => done(false));
  };
  return { request, stop: () => cancel?.() };
}

/** The recovery page has no session view. Read the native one after the old
 * queues drain, and defer a close that overlaps the save picker or write. */
export function recoveryClose(edits: Promise<boolean>, ask: () => void, leave: () => Promise<unknown>, failed: () => void) {
  const checking = { current: false };
  let phase: "ready" | "asking" | "saving" | "exiting" = "ready";
  let queued = false, stopped = false;
  const quit = () => {
    if (stopped || phase === "exiting" || phase === "saving") return;
    close.stop();
    const previous = phase;
    phase = "exiting";
    void leave().catch(() => { phase = previous; failed(); });
  };
  const close = closeRequests(checking, signal => settleForClose(signal, () => edits, () => {}),
    () => { phase = "asking"; ask(); }, quit);
  return {
    quit,
    request() {
      if (stopped || checking.current) return;
      if (phase === "saving") queued = true;
      else if (phase === "ready") close.request(false, false);
    },
    stop() { stopped = true; close.stop(); },
    async save(write: () => Promise<boolean>) {
      if (stopped || phase === "exiting" || phase === "saving") return;
      queued = checking.current;
      close.stop();
      phase = "saving";
      let saved = false;
      try { saved = await write(); }
      finally {
        phase = "ready";
        if (queued && !stopped) close.request(!saved, false);
      }
    },
  };
}
