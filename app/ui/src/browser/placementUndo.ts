import type { ArrangementStamp } from "../api/arrangement";

const prefix = "pending-sound:";
let sequence = 0;

export function isSoundUndo(token?: string) {
  return token?.startsWith(prefix) === true;
}

export function pendingSound(name: string, clip: boolean, revision: Promise<ArrangementStamp>) {
  // Match the native history label's whitespace and 40-character limit.
  const label = Array.from(((clip ? "Place " : "Add channel ") + name).trim().replace(/\s+/gu, " "));
  const text = label.length > 40 ? label.slice(0, 39).join("") + "…" : label.join("");
  return {
    id: prefix + ++sequence,
    name: clip ? "Placed clip " + text.slice(6) : "Added " + text.slice(4),
    revision: revision.catch(() => null),
  };
}

export type PendingSound = ReturnType<typeof pendingSound>;
