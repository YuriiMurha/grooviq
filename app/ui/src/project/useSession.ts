import { ActionError, type Notify } from "../toast/action";
import { historyHead } from "../api/arrangement";
import { echoesView, UndoLine } from "../hint/undoLine";
import { runPreview, type PreviewQueue } from "./previewQueue";
import { sampleReplaced } from "../rack/sampleRevision";
import { runHistoryLane, type HistoryLaneAdapter, type HistoryResult } from "./globalHistory";
import { patternList, type PatternStamp as HistoryPatternStamp } from "../api/patterns";
import { samplerTrim, type TrimAction } from "../api/samplerTrim";
import { PatternRevisionChain, ProjectCommandQueue, registerSettlement } from "./pending";
import type { PatternsView, PatternStamp } from "../api/patterns";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { resolveSessionEdit, runSessionView, type SessionEdit } from "./sessionEdit";
import { observeExitInput } from "./exitInput";
import { appPendingInput, errorText, projectEdit, projectView, type ProjectView } from "../api/project";
import type { ProjectContextValue, ProjectStamp } from "./context";
import { isProjectReplacing, isProjectReplacementPending, onProjectReplaceFailed, onProjectReplacing, projectGeneration } from "./replacement";
import { trackInitialLoad, type InitialLoadState } from "./initialLoading";

/** An edit whose project was replaced before its turn came: dropped without a toast. */
const STALE = new Error("stale edit");

interface Session {
  view: ProjectView | null;
  /** When the project last became clean (opened, new, saved), in ms; for "Saved N s ago". */
  cleanSince: number;
}

/** The current project and the one queue every command that returns a view goes through. */
export function useSession(notify: Notify) {
  const onError = useCallback((message: string) => notify(message, true), [notify]);
  const [state, setState] = useState<Session>(() => ({ view: null, cleanSince: Date.now() }));
  const [initialLoad, setInitialLoad] = useState<InitialLoadState>("pending");
  const latest = useRef(state);
  const [undoLine] = useState(() => new UndoLine(view => historyHead(true, view)));
  useEffect(() => {
    const start = onProjectReplacing(() => undoLine.publish(null));
    const failed = onProjectReplaceFailed(() => undoLine.publish(latest.current.view));
    return () => { start(); failed(); };
  }, [undoLine]);
  const queue = useRef(new ProjectCommandQueue());
  const exitInput = useRef<ReturnType<typeof observeExitInput> | null>(null);
  useLayoutEffect(() => {
    const observer = observeExitInput(queue.current, () => latest.current.view, (generation, pending) => {
      void appPendingInput(generation, pending).catch(error => console.warn("Could not update pending input", error));
    });
    exitInput.current = observer;
    window.addEventListener("input", observer.refresh);
    window.addEventListener("focusout", observer.refresh);
    return () => {
      window.removeEventListener("input", observer.refresh);
      window.removeEventListener("focusout", observer.refresh);
      observer.stop();
      exitInput.current = null;
    };
  }, []);
  const revisions = useRef(new PatternRevisionChain());
  useEffect(() => registerSettlement(() => queue.current.flush()), []);
  /** Commands that change the project, sent or queued, whose view is not in yet. */
  const unanswered = useRef(0);

  const adopt = useCallback((view: ProjectView, readback = false, repaired?: number) => {
    const prev = latest.current;
    if (prev.view === view) return;
    // A late reply about a project that was replaced since: the open one is drawn, not it.
    if (prev.view && (view.generation < prev.view.generation ||
      (view.generation === prev.view.generation && view.patternRevision < prev.view.patternRevision))) return;
    const becameClean =
      !view.dirty && (prev.view === null || prev.view.dirty || prev.view.path !== view.path);
    latest.current = { view, cleanSince: becameClean ? Date.now() : prev.cleanSince };
    exitInput.current?.refresh();
    setState(latest.current);
    if (prev.view?.generation === view.generation) {
      const prior = new Map(prev.view.channels.map(c => [c.id, c]));
      for (const channel of view.channels) {
        const old = prior.get(channel.id);
        // Repair expires a pending drop, but its own editor still owns Undo reset.
        if (old && ((channel.id !== repaired && old.sampleRevision !== channel.sampleRevision) ||
          old.sampleReference !== channel.sampleReference)) sampleReplaced(channel.id);
      }
    }
    if (!readback || !echoesView(prev.view, view)) undoLine.publish(view);
  }, [undoLine]);

  /** Runs `fn` after everything before it has finished. */
  const enqueue = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    return queue.current.enqueue(fn, false);
  }, []);

  const enqueueMixPreview = useCallback<PreviewQueue>(
    (origin, channel, work) => enqueue(() => runPreview(origin, channel, work,
      () => latest.current.view, projectGeneration, error => onError(errorText(error)))),
    [enqueue, onError],
  );

  const enqueueMutation = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const finish = undoLine.begin();
    const result = queue.current.enqueue(fn, true);
    void result.then(() => finish(), () => finish(latest.current.view));
    return result;
  }, [undoLine]);
  const run = useCallback(
    async (command: () => Promise<ProjectView>) => {
      try {
        await runSessionView(command, projectView, unanswered, enqueue, enqueueMutation, adopt);
        return true;
      } catch (e) {
        if (e instanceof ActionError) notify(e.message, true, e.action, e.detail);
        else if (e !== STALE) onError(errorText(e));
        return false;
      }
    },
    [adopt, enqueue, enqueueMutation, onError, notify],
  );
  /** Sends `edit` for the project shown now: if another replaced it before the edit's turn, the
   * engine refuses it. */
  const apply = useCallback(
    (edit: SessionEdit, still?: () => boolean, origin?: PatternStamp) => {
      if (isProjectReplacing()) return Promise.resolve(false);
      const generation = latest.current.view?.generation ?? 0;
      const at = origin ?? { generation, patternId: latest.current.view?.pattern.id ?? 0, revision: latest.current.view?.notesRevision ?? 1 };
      return run(async () => {
        if (still && !still()) throw STALE;
        const command = resolveSessionEdit(edit, latest.current.view, generation);
        if (!command) throw STALE;
        const resolved = revisions.current.resolve(at);
        const next = await projectEdit(command, generation, resolved);
        if (next.generation === resolved.generation && next.pattern.id === resolved.patternId) revisions.current.accepted(resolved, next.notesRevision);
        return next;
      });
    },
    [run],
  );
  /** A change was sent and its view is not in yet: the project may be dirtier than it shows. */
  const unsettled = useCallback(() => unanswered.current > 0, []);
  const stamp = useCallback(
    (): ProjectStamp => ({ generation: latest.current.view?.generation ?? 0, replacements: projectGeneration() }),
    [],
  );
  const runFor = useCallback(
    (at: ProjectStamp, command: (generation: number) => Promise<ProjectView>, still?: () => boolean) => {
      if (isProjectReplacing()) return Promise.resolve(false);
      return run(() =>
        isProjectReplacementPending() || projectGeneration() !== at.replacements ||
        latest.current.view?.generation !== at.generation || (still && !still()) ? Promise.reject(STALE) : command(at.generation),
      );
    },
    [run],
  );

  // The project the engine holds at start.
  useEffect(() => {
    const request = enqueue(projectView);
    const cancelNotice = trackInitialLoad(request, setInitialLoad);
    request.then(adopt, (e: unknown) => onError(errorText(e)));
    return cancelNotice;
  }, [adopt, enqueue, onError]);

  const trim = useCallback(async (channel: number, action: TrimAction, still: () => boolean) => {
    if (action.kind !== "view") unanswered.current++;
    try {
      return await (action.kind === "view" ? enqueue : enqueueMutation)(async () => {
        if (!still()) return null;
        const reply = await samplerTrim(channel, action);
        if (!still()) return null;
        if (action.kind !== "view" && reply.status === "applied" && reply.changed) {
          const view = await projectView();
          if (!still()) return null;
          adopt(view, false, channel);
        }
        return reply;
      });
    } finally { if (action.kind !== "view") unanswered.current--; }
  }, [enqueue, enqueueMutation, adopt]);

  // Pattern actions settle this queue externally; publication must not enqueue the action again.
  const publishPatterns = useCallback((next: PatternsView, at: ProjectStamp, publication?: "admitted"): boolean => {
    const shown = latest.current.view;
    if ((publication === "admitted" ? isProjectReplacementPending() : isProjectReplacing()) ||
      projectGeneration() !== at.replacements || next.generation !== at.generation ||
      next.view.generation !== at.generation || next.view.pattern.id !== next.selected ||
      !next.patterns.some((pattern) => pattern.id === next.selected)) return false;
    if (shown && (shown.generation !== at.generation || shown.patternRevision > next.revision ||
      (shown.pattern.id === next.selected && shown.notesRevision > next.view.notesRevision))) return false;
    adopt(next.view, true);
    return true;
  }, [adopt]);

  const history = useCallback(async (at: ProjectStamp, command: () => Promise<HistoryResult>,
    still: () => boolean, invalidate: (stamp: HistoryPatternStamp) => void, publishArrangement: HistoryLaneAdapter["publishArrangement"]): Promise<HistoryResult> => {
    const captured = { ...at };
    unanswered.current++;
    try {
      return await runHistoryLane(captured, command, {
        enqueueMutation,
        canStart: still,
        current: () => !isProjectReplacementPending() && projectGeneration() === captured.replacements &&
          latest.current.view?.generation === captured.generation,
        readView: projectView, readPatterns: patternList, invalidate, publishArrangement,
        adopt: view => adopt(view),
      });
    } finally { unanswered.current--; }
  }, [enqueueMutation, adopt]);

  const acceptedView = useCallback(() => latest.current.view, []);
  const acceptNotes = useCallback((view: ProjectView) => adopt(view, true), [adopt]);
  const context: ProjectContextValue = { view: state.view, acceptedView, enqueueMixPreview, apply, run, setView: acceptNotes, stamp, runFor, trim, publishPatterns };
  return { undoLine, view: state.view, initialLoad, cleanSince: state.cleanSince, latest, adopt, enqueue, enqueueMutation, resolvePatternStamp: (origin: PatternStamp) => revisions.current.resolve(origin), acceptPatternStamp: (origin: PatternStamp, revision: number) => revisions.current.accepted(origin, revision), apply, unsettled, publishPatterns, history, context };
}
