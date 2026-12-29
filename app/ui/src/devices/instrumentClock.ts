/** The scope and the automated controls share one cadence and one outstanding
 * request, even while the old host is being replaced. */
type Poll = () => Promise<void> | void;
export function createInstrumentClock(now = () => performance.now()) {
  const polls = new Set<Poll>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, last = -Infinity;

  function schedule() {
    if (timer !== undefined || running || !polls.size) return;
    timer = setTimeout(tick, Math.max(0, Math.ceil(last + 33 - now())));
  }
  async function tick() {
    timer = undefined;
    if (now() < last + 33) { schedule(); return; }
    running = true;
    last = now();
    try {
      // Subscriptions added while a request settles start on the next tick.
      for (const poll of [...polls]) {
        if (!polls.has(poll)) continue;
        // A broken display must not starve the other subscribers.
        try { await poll(); } catch { continue; }
      }
    } finally {
      running = false;
      schedule();
    }
  }
  return (poll: Poll) => {
    polls.add(poll);
    schedule();
    return () => {
      polls.delete(poll);
      if (!polls.size) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  };
}

export const subscribeInstrumentPoll = createInstrumentClock();
