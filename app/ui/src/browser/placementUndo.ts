const prefix = "pending-sound:";
let sequence = 0;

export function isSoundUndo(token?: string) {
  return token?.startsWith(prefix) === true;
}

// null is an empty history. A failed read must never look like one.
export function pendingSound(name: string, head: Promise<string | null>) {
  return {
    id: prefix + ++sequence,
    name: "adding " + (name || "sound"),
    head: head.catch(() => undefined),
  };
}

export type PendingSound = ReturnType<typeof pendingSound>;
