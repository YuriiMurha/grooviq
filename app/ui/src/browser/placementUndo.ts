const prefix = "pending-sound:";
let sequence = 0;

export function isSoundUndo(token?: string) {
  return token?.startsWith(prefix) === true;
}

// null is an empty history. A failed or outstanding read is unknown.
export type PendingSound = { id: string; name: string; token?: string | null };

export function pendingSound(name: string): PendingSound {
  return { id: prefix + ++sequence, name: "adding " + (name || "sound") };
}

export function soundIsNext(sound: PendingSound, head: string | null | undefined) {
  return sound.token === undefined || head === undefined || sound.token === head;
}
