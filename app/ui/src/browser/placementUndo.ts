import type { UndoState } from "../hint/undoLine";

const prefix = "pending-sound:";
let sequence = 0;

export function isSoundUndo(token?: string) {
  return token?.startsWith(prefix) === true;
}

// null is an empty history. A failed or outstanding read is unknown.
export type PendingSound = { id: string; name: string; token?: string | null; sent?: boolean };

export function pendingSound(name: string, swap?: string): PendingSound {
  return { id: prefix + ++sequence, name: swap ? "swapping the sound of " + swap : "adding " + (name || "sound") };
}

export function soundIsNext(sound: PendingSound, head: string | null) {
  return sound.token === undefined || sound.token === head;
}

export function soundForUndo(sound: PendingSound | null, native: UndoState) {
  // The placement's own send also puts the shared line into "adjusting".
  if (sound?.sent) return sound;
  return sound && typeof native !== "string" && soundIsNext(sound, native?.token ?? null)
    ? sound : undefined;
}
