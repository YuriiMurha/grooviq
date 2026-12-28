export type SeekReceipt = Readonly<{ id: bigint; deadline: number }>;

// A later frame can omit the receipt while the IPC reply is still in flight.
export function latestAppliedSeekId(current: bigint, observed: bigint): bigint {
  return observed > current ? observed : current;
}

export function seekReceiptSettled(receipt: SeekReceipt, applied: bigint, now: number): boolean {
  return applied >= receipt.id || now >= receipt.deadline;
}

// Session identity changes at disconnect and replacement, even at the same tick.
export function createRulerLive() {
  let session = { appliedSeekId: 0n };
  const position = { current: null as number | null };
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    position,
    get current() { return session; },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    observe(tick: number, receipt: bigint) {
      const applied = latestAppliedSeekId(session.appliedSeekId, receipt);
      if (tick === position.current && applied === session.appliedSeekId) return;
      position.current = tick;
      session.appliedSeekId = applied;
      notify();
    },
    reset() {
      position.current = null;
      session = { appliedSeekId: 0n };
      notify();
    },
  };
}

export type RulerLive = ReturnType<typeof createRulerLive>;
