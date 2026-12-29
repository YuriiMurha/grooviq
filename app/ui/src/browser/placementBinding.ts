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
  expires: number,
  beforeSend?: () => Promise<void>,
): Promise<void | "deferred"> {
  let deferred = false;
  let delivered = false;
  let refusal: { reason: unknown } | undefined;
  let queued: Promise<void> | undefined;
  const result = await withRollHistoryBarrier(still => {
    queued = enqueue(async () => {
      if (!valid()) return;
      if (beforeSend) await beforeSend();
      if (performance.now() >= expires) {
        refusal = { reason: "notAdded" };
        return;
      }
      // The roll barrier's still() checks the pointer again at this turn.
      if (!still() || !allowed()) {
        deferred = true;
        return;
      }
      await work.run(async () => {
        try { await edit(); }
        catch (reason) { refusal = { reason }; }
      }, () => true);
      delivered = true;
    });
    return queued;
  }, valid);
  // Detaching the roll releases its barrier immediately. A project command
  // already sent still owns this placement until its answer arrives.
  await queued;
  if (refusal) throw refusal.reason;
  if (delivered) return;
  if (deferred || (result.status === "cancelled" && result.reason === "blocked")) return "deferred";
  throw result.status === "cancelled" ? result.error ?? "unsettled" : "unsettled";
}

export function clipPosition(
  tick: number, track: number, tracks: readonly { id: number }[] | undefined, signature: TimeSignature,
) {
  const index = tracks?.findIndex(t => t.id === track) ?? -1;
  const beat = tick / (3840 / signature.unit);
  return { track: index < 0 ? null : index + 1,
    bar: Math.floor(beat / signature.beats) + 1, beat: beat % signature.beats + 1 };
}

// A system picker is a project transition. Waiting inside either edit queue
// would prevent Save from finishing its own settlement.
export async function waitForDialog(ready: () => boolean, valid: () => boolean, expires: number) {
  while (valid()) {
    if (performance.now() >= expires) throw "notAdded";
    if (ready() && !historyDragActive()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw "cancelled";
}

type Revision = { generation: number; revision: number };
type ClipList = Revision & { clips: readonly { id: number }[]; total: number };

export function acceptedClipIds(list: ClipList | null, current: Revision, generation: number) {
  if (!list || list.generation !== generation || current.generation !== generation ||
      list.revision !== current.revision || list.clips.length !== list.total) return null;
  return list.clips.map(clip => clip.id);
}
