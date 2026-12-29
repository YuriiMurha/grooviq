import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PatternsView, ProjectView } from "../api/generated/contract";
import { Icon } from "../kit/icons";
import { hasPendingInput, observePendingInput, pendingInput } from "../project/pending";
import { isProjectReplacing } from "../project/replacement";
import type { UndoLine } from "./undoLine";

export interface UndoProps {
  line: UndoLine;
  pendingSound?: { id: string; name: string };
  undo: (token: string) => void;
  patterns: PatternsView | null;
  view: ProjectView | null;
}

function PendingLabel({ previous, adjusting }: { previous: string; adjusting: boolean }) {
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    if (!adjusting) return;
    const timer = setTimeout(() => setDelayed(true), 150);
    return () => clearTimeout(timer);
  }, [adjusting]);
  return delayed ? "Adjusting…" : previous;
}

export function UndoButton({ line, undo, patterns, view, pendingSound }: UndoProps) {
  const state = useSyncExternalStore(line.subscribe, line.snapshot);
  const input = useSyncExternalStore(observePendingInput, pendingInput);
  const pressed = useRef<string | null>(null);
  const pressedSound = useRef<string | undefined>(undefined);
  const sound = !input ? pendingSound : undefined;
  const head = sound ? { token: sound.id, action: sound.name, pattern: null, destination: null }
    : !input && state && typeof state === "object" ? state : null;
  const pattern = head?.pattern != null && view && view.pattern.id !== head.pattern &&
    patterns?.generation === view.generation && patterns.revision === view.patternRevision
    ? patterns.patterns.find(p => p.id === head.pattern)?.name : null;
  const action = head ? head.action + (pattern ? " in " + pattern : "") : "";
  // Retain only the words through short waits. The old token is never actionable.
  const [previous, setPrevious] = useState("");
  const waiting = !sound && (state === "adjusting" || state === "reading" || input !== null);
  const adjusting = input === "adjusting" || state === "adjusting";
  const ready = sound ? action : state === "recording" ? "Recording…" : state === "unavailable" ? "History unavailable" : action;
  if ((!waiting || state === null) && previous !== ready) setPrevious(ready);
  const label = !waiting ? ready : input === "transition" || state === "recording" ? previous
    : <PendingLabel previous={previous} adjusting={adjusting} />;
  const hint = head ? (head.destination ? "Restore " + head.destination : "Undo: " + action) : undefined;
  return (
    <div className="undo-line">
      <span className="undo-action" title={action || undefined}>{label}</span>
      <button type="button" className="undo-button" aria-label={head ? "Undo: " + action : "Undo"}
        aria-disabled={!head} data-hint={hint} title={hint}
        onPointerDown={() => { pressed.current = head?.token ?? null; pressedSound.current = sound?.id; }}
        onClick={event => {
          // A blur may commit an edit between the press and click.
          if (hasPendingInput() || isProjectReplacing()) return;
          const id = event.detail ? pressedSound.current : sound?.id;
          if (id) {
            // Publication can replace this ID with its native receipt mid-press.
            if (!sound || sound.id === id) undo(id);
            return;
          }
          if (!head || sound || (event.detail && pressed.current !== head.token) || line.snapshot() !== head) return;
          undo(head.token);
        }}>
        <Icon name="undo-2" size={16} />Undo
      </button>
    </div>
  );
}
