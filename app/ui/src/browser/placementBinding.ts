import type { TimeSignature } from "../api/generated/contract";
import { historyDragActive, withRollHistoryBarrier } from "../project/noteHistory";
import type { TransitionWork } from "../project/pending";

// A placement has its own refusal feedback. Returning it as data inside the
// two queues prevents the same refusal from blocking the next sound or Undo.
export async function publishInOrder(
  enqueue: (job: () => Promise<void>) => Promise<void>,
  work: TransitionWork,
  valid: () => boolean,
  allowed: () => boolean,
  edit: () => Promise<void>,
) {
  let delivered = false;
  let refusal: { reason: unknown } | undefined;
  const result = await withRollHistoryBarrier(still => enqueue(async () => {
    if (!still() || !allowed() || historyDragActive()) return;
    await work.run(async () => {
      try { await edit(); }
      catch (reason) { refusal = { reason }; }
    }, () => true);
    delivered = true;
  }), valid);
  if (refusal) throw refusal.reason;
  // A roll can close after dispatch. The same project's answer still counts.
  if (!delivered) throw result.status === "cancelled" ? result.error ?? "unsettled" : "unsettled";
}

export function clipPosition(
  tick: number, track: number, tracks: readonly { id: number }[] | undefined, signature: TimeSignature,
) {
  const index = tracks?.findIndex(t => t.id === track) ?? -1;
  const beat = tick / (3840 / signature.unit);
  return { track: index < 0 ? null : index + 1,
    bar: Math.floor(beat / signature.beats) + 1, beat: beat % signature.beats + 1 };
}
