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
