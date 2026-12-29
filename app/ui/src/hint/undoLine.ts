import type { HistoryHead, ProjectView } from "../api/generated/contract";

export type UndoAction = Pick<HistoryHead, "token" | "pattern"> & { action: string; destination: string | null };
export type UndoState = UndoAction | "reading" | "adjusting" | "recording" | "unavailable" | null;

/** Pattern-list and notes-changed reads can echo the original edit.
 * Other publications (notably mix and clip changes) need not bump either revision. */
export function echoesView(previous: ProjectView | null, next: ProjectView) {
  return previous?.generation === next.generation && previous.patternRevision === next.patternRevision &&
    previous.pattern.id === next.pattern.id && previous.notesRevision === next.notesRevision &&
    previous.recording === next.recording && previous.projectCanUndo === next.projectCanUndo &&
    previous.projectCanRedo === next.projectCanRedo;
}

/** Never put a label lookup in front of an edit. Only the latest publication can
 * install its result, even if an old project responds after Open. */
export class UndoLine {
  private sequence = 0;
  private unconfirmed: ProjectView | null = null;
  private pending = 0;
  private state: UndoState = null;
  private listeners = new Set<() => void>();

  constructor(private read: (view: ProjectView) => Promise<UndoAction | null>) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = (): UndoState => this.pending && this.state !== "recording" ? "adjusting" : this.state;
  private notify() { for (const listener of this.listeners) listener(); }

  begin() {
    this.pending++;
    this.notify();
    return (failedView?: ProjectView | null) => {
      this.pending--;
      // Another publication may have raced a lost reply after native commit.
      if (failedView) this.publish(failedView);
      else this.notify();
    };
  }

  /** Show the transport as disarmed but never advertise a pre-fence action. */
  withoutHead(view: ProjectView) {
    this.unconfirmed = view;
    return view;
  }

  publish(view: ProjectView | null) {
    const sequence = ++this.sequence;
    const skip = !view || view === this.unconfirmed;
    this.unconfirmed = null;
    this.state = skip ? null : view.recording ? "recording" : "reading";
    this.notify();
    if (skip || view.recording) return;
    const show = (next: UndoState) => {
      if (sequence !== this.sequence) return;
      this.state = next;
      this.notify();
    };
    void this.read(view).then(show, () => show("unavailable"));
  }
}
