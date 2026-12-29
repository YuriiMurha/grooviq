import { useRef, useSyncExternalStore } from "react";
import type { PatternsView, ProjectView } from "../api/generated/contract";
import { Icon } from "../kit/icons";
import { hasPendingInput, observePendingInput } from "../project/pending";
import { isProjectReplacing } from "../project/replacement";
import type { UndoLine } from "./undoLine";

export interface UndoProps {
  line: UndoLine;
  undo: (token: string) => void;
  patterns: PatternsView | null;
  view: ProjectView | null;
}

export function UndoButton({ line, undo, patterns, view }: UndoProps) {
  const state = useSyncExternalStore(line.subscribe, line.snapshot);
  const adjusting = useSyncExternalStore(observePendingInput, hasPendingInput);
  const pressed = useRef<string | null>(null);
  const head = !adjusting && state && typeof state === "object" ? state : null;
  const pattern = head?.pattern != null && view && view.pattern.id !== head.pattern &&
    patterns?.generation === view.generation && patterns.revision === view.patternRevision
    ? patterns.patterns.find(p => p.id === head.pattern)?.name : null;
  const action = head ? head.action + (pattern ? " in " + pattern : "") : "";
  const status = state === "recording" ? "Recording…" : adjusting || state === "adjusting" ? "Adjusting…"
    : state === "unavailable" ? "History unavailable" : "";
  const hint = head ? (head.destination ? "Restore " + head.destination : "Undo: " + action) : undefined;
  return (
    <div className="undo-line">
      <span className="undo-action" title={action || undefined}>{action || status}</span>
      <button type="button" className="undo-button" aria-label={head ? "Undo: " + action : "Undo"}
        aria-disabled={!head} data-hint={hint} title={hint}
        onPointerDown={() => { pressed.current = head?.token ?? null; }}
        onClick={event => {
          // A blur may commit an edit between the press and click.
          if (!head || (event.detail && pressed.current !== head.token) || line.snapshot() !== head ||
              hasPendingInput() || isProjectReplacing()) return;
          undo(head.token);
        }}>
        <Icon name="undo-2" size={16} />Undo
      </button>
    </div>
  );
}
