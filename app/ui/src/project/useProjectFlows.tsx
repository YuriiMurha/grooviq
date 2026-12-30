import { missingClips } from "../playlist/audio/media";
import { bindingFor } from "../find/bindings";
import type { PlaylistModel } from "../playlist/usePlaylist";
import type { Notify } from "../toast/action";
import { saveNotice } from "./saveNotice";
import { beginProjectTransition, finishAdjustments, hasProjectDraft } from "./pending";
import { closeRequests, settleForClose } from "./closeRequest";
import { settlePattern } from "../api/patterns";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  appExit,
  errorText,
  onAutosaved,
  onCloseRequested,
  projectNew,
  projectOpen,
  projectSave,
  projectSaveAs,
  projectView,
  recoveryDiscard,
  recoveryRestore,
  recoveryStatus,
  type OpenResult,
  type ProjectView,
  type RecoveryStatus,
} from "../api/project";
import { RecoveryDialog } from "./RecoveryDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { ExportDialog } from "./ExportDialog";
import { projectReplaceFailed, projectReplaced, projectReplacing } from "./replacement";
import type { MenuAction } from "./shortcuts";

const PROJECT_FILTER = [{ name: "Grooviq project", extensions: ["grooviq"] }];

/** What the "Save changes?" prompt is for. */
type Why = "new" | "open" | "close";
const WHY_TEXT: Record<Why, string> = {
  new: "before starting a new project",
  open: "before opening another project",
  close: "before closing Grooviq",
};

interface Pending {
  why: Why;
  name: string;
  /** What happens once the changes are saved or dropped. */
  proceed: () => Promise<void>;
}

interface Deps {
  resume?: boolean;
  /** The current project; the flows read it through a ref, so this may change at will. */
  view: ProjectView | null;
  adopt: (view: ProjectView) => void;
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  toast: Notify;
  playlist: PlaylistModel;
  /** Stops the transport if it plays (a project that is replaced must not keep playing). */
  stopIfPlaying: () => Promise<void>;
  /** A change was sent (or queued) and its view is not in yet: the project counts as unsaved. */
  unsettled: () => boolean;
  /** Resolves once the piano roll's queued edits are answered: `false` if any was refused. */
  settle: () => Promise<boolean>;
  settleReplacement?: () => Promise<boolean>;
}

/** Every project action (new, open, save, save as, export), the "Save changes?" guard, the
 * close request, crash recovery and the autosave clock. It returns the dialogs to render. */
export function useProjectFlows({ resume, view, adopt, enqueue, toast, playlist, stopIfPlaying, unsettled, settle, settleReplacement = settle }: Deps) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [recovery, setRecovery] = useState<RecoveryStatus | null>(null);
  const [exporting, setExporting] = useState(false);
  const [autosavedAt, setAutosavedAt] = useState<number | null>(null);
  const viewRef = useRef(view);
  const pendingRef = useRef(pending);
  const busy = useRef(false);
  const unsettledRef = useRef(unsettled);
  const settleRef = useRef({ settle, settleReplacement });

  // Shortcuts can arrive as soon as the project view commits, before passive effects run.
  useLayoutEffect(() => {
    viewRef.current = view;
    pendingRef.current = pending;
    unsettledRef.current = unsettled;
    settleRef.current = { settle, settleReplacement };
  }, [view, pending, unsettled, settle, settleReplacement]);

  const fail = useCallback((e: unknown) => toast(errorText(e), true), [toast]);

  const missing = useRef<{ generation: number; assets: Set<number>; detail: string } | null>(null);
  useEffect(() => {
    const pending = missing.current;
    const { state, automationContext } = playlist;
    if (!pending || (!state.snapshot && !state.message)) return;
    if (pending.generation !== view?.generation) return;
    missing.current = null;
    const current = missingClips(pending.generation, pending.assets, () => automationContext().state.snapshot);
    if (current()) toast("Audio is missing from the Playlist.", true,
      { label: "Show Playlist", current, command: () => bindingFor("playlist")?.run() }, pending.detail);
    else toast("A sound is missing from the project.", true, undefined, pending.detail);
  }, [playlist, toast, view]);

  /** Opens or recovers a project: the view, then one toast per warning. */
  const adoptOpened = useCallback(
    ({ view: opened, warnings }: OpenResult) => {
      adopt(opened);
      setAutosavedAt(null);
      const assets = new Set<number>(), details: string[] = [];
      for (const w of warnings) {
        const asset = /^Audio asset (\d+): its sample (?:is missing|"[^]*" could not be decoded)/.exec(w);
        const row = /^Channel "(.*)": its sample is missing from the project file\./.exec(w);
        if (asset) { assets.add(Number(asset[1])); details.push(w); }
        else if (row) toast(`The sound for ${row[1]} is missing. Find the file to hear it again.`, true, undefined, w);
        else toast(w, true);
      }
      missing.current = assets.size ? { generation: opened.generation, assets, detail: details.join(" ") } : null;
    },
    [adopt, toast],
  );

  /** Waits for the piano roll's queued edits; `false`, with a warning, if any was refused: what
   * the person drew is not all in the project, so nothing is saved (and nothing replaces it). */
  const settled = useCallback(async (replacing = false): Promise<boolean> => {
    const { settle, settleReplacement } = settleRef.current;
    if (await (replacing ? settleReplacement() : settle())) {
      const reply = await settlePattern();
      if (reply.status === "refused") { toast(reply.message, true); return false; }
      adopt(reply.state.view);
      return true;
    }
    toast("Your latest note edits could not be applied, so the project was not saved. Check the notes, then save again.", true);
    return false;
  }, [toast, adopt]);

  /** Saves as a path the person picks; `false` if they cancel or it fails. */
  const saveAs = useCallback(async (): Promise<boolean> => {
    const current = viewRef.current;
    if (!current) return false;
    const finish = beginProjectTransition();
    try {
      const path = await saveDialog({
        title: "Save project as",
        defaultPath: current.path ?? `${current.name}.grooviq`,
        filters: PROJECT_FILTER,
      });
      if (!path) return false;
      // The notes the person drew are saved too, even those still on their way.
      if (!(await settled())) return false;
      adopt(await enqueue(() => projectSaveAs(path)));
      return true;
    } catch (e) {
      // A rename may have succeeded before directory sync failed.
      await enqueue(projectView).then(adopt).catch(() => {});
      saveNotice(toast, errorText(e), () => viewRef.current?.generation === current.generation &&
        viewRef.current.path === current.path);
      return false;
    } finally { finish(); }
  }, [adopt, enqueue, toast, settled]);

  /** Saves in place (an untitled project asks for a path); `true` only if it is saved. */
  const save = useCallback(async (): Promise<boolean> => {
    const current = viewRef.current;
    if (!current) return false;
    if (current.path === null) return saveAs();
    const finish = beginProjectTransition();
    try {
      if (!(await settled())) return false;
      adopt(await enqueue(projectSave));
      return true;
    } catch (e) {
      // A rename may have succeeded before directory sync failed.
      await enqueue(projectView).then(adopt).catch(() => {});
      saveNotice(toast, errorText(e), () => viewRef.current?.generation === current.generation &&
        viewRef.current.path === current.path);
      return false;
    } finally { finish(); }
  }, [adopt, enqueue, toast, saveAs, settled]);

  /** Sends a command that replaces the project (New, Open, Restore), telling what is keyed by
   * the old project's channels before it goes and once it succeeded or failed. */
  const replaceWith = useCallback(
    async <T,>(command: () => Promise<T>): Promise<T> => {
      const finish = beginProjectTransition();
      const failReplacement = () => { finish(); projectReplaceFailed(); };
      try {
        await settled(true).then(ready => {
          if (!ready) throw new Error("Pending edits were refused; the project was not replaced.");
        }).catch(error => { failReplacement(); throw error; });
        projectReplacing();
        return await enqueue(async () => {
          try {
            const result = await command();
            projectReplaced();
            return result;
          } catch (error) {
            // Readers queued during replacement need to know which project survived.
            failReplacement();
            throw error;
          }
        });
      } finally { finish(); }
    },
    [enqueue, settled],
  );

  const newProject = useCallback(async () => {
    await stopIfPlaying();
    adopt(await replaceWith(projectNew));
    setAutosavedAt(null);
  }, [adopt, replaceWith, stopIfPlaying]);

  const openProject = useCallback(async () => {
    const finish = beginProjectTransition();
    try {
      const path = await openDialog({ title: "Open project", multiple: false, directory: false, filters: PROJECT_FILTER });
      if (typeof path !== "string") return;
      await stopIfPlaying();
      adoptOpened(await replaceWith(() => projectOpen(path)));
    } finally { finish(); }
  }, [adoptOpened, replaceWith, stopIfPlaying]);

  /** Runs `proceed` now if nothing is unsaved, else after the "Save changes?" prompt. */
  const guarded = useCallback((why: Why, proceed: () => Promise<void>) => {
    finishAdjustments();
    const current = viewRef.current;
    // An edit still on its way may make it dirty: ask, rather than drop it unasked.
    if (current?.dirty === false && !unsettledRef.current() && !hasProjectDraft()) {
      proceed().catch(fail);
    } else {
      setPending({ why, name: current?.name ?? "this project", proceed });
    }
  }, [fail]);

  const perform = useCallback(
    (action: MenuAction) => {
      if (action === "export") {
        finishAdjustments();
        setExporting(true);
        return;
      }
      // One flow at a time: a second shortcut while a file prompt is up does nothing.
      if (busy.current) return;
      const run = (work: () => Promise<unknown>) => {
        busy.current = true;
        work()
          .catch(fail)
          .finally(() => {
            busy.current = false;
          });
      };
      if (action === "new") guarded("new", newProject);
      else if (action === "open") guarded("open", openProject);
      else if (action === "save") run(save);
      else run(saveAs);
    },
    [fail, guarded, newProject, openProject, save, saveAs],
  );

  const answer = (p: Pending, how: "save" | "discard" | "cancel") => {
    setPending(null);
    if (how === "cancel") return;
    const go = async () => {
      if (how === "save" && !(await save())) return;
      await p.proceed();
    };
    go().catch(fail);
  };

  useEffect(() => {
    const close = closeRequests(
      busy,
      signal => settleForClose(signal, settleRef.current.settle, adopt),
      () => {
        setPending({ why: "close", name: viewRef.current?.name ?? "this project", proceed: async () => { await appExit(); } });
      },
      () => { void appExit().catch(fail); },
    );
    const unlisten = onCloseRequested(() => {
      close.request(viewRef.current?.dirty ?? true, pendingRef.current?.why === "close");
    });
    return () => {
      close.stop();
      void unlisten.then(stop => stop());
    };
  }, [adopt, fail]);

  useEffect(() => {
    const unlisten = onAutosaved(setAutosavedAt);
    return () => {
      unlisten.then((stop) => stop());
    };
  }, []);

  // A crash left an autosave behind: offer it.
  useEffect(() => {
    if (resume) return;
    recoveryStatus().then(
      (status) => setRecovery(status),
      () => {},
    );
  }, [resume]);

  const restore = () => {
    setRecovery(null);
    replaceWith(recoveryRestore).then(adoptOpened, fail);
  };
  const discard = () => {
    setRecovery(null);
    recoveryDiscard().catch(fail);
  };

  const retry = useRef<() => void>(null);
  const cancelDialog = () => {
    const generation = view?.generation ?? 0;
    retry.current = () => {
      if ((viewRef.current?.generation ?? 0) !== generation) return;
      if (pending) setPending(pending);
      else if (exporting) setExporting(true);
      else if (!viewRef.current?.dirty && !unsettledRef.current() && !hasProjectDraft()) setRecovery(recovery);
      else toast("Save your changes first. The autosave will be offered next time you start Grooviq.", true);
    };
    pendingRef.current = null;
    setPending(null);
    setExporting(false);
    setRecovery(null);
  };
  const retryDialog = () => { retry.current?.(); retry.current = null; };

  const dialogs: ReactNode = (
    <>
      {recovery && <RecoveryDialog savedAt={recovery.savedAt} restore={restore} discard={discard} />}
      {exporting && view && <ExportDialog name={view.name} onClose={() => setExporting(false)} />}
      {pending && (
        <ConfirmDialog
          title="Save changes?"
          message={`Save the changes to "${pending.name}" ${WHY_TEXT[pending.why]}?`}
          actions={[
            { label: "Save", hint: "Saves the project, then carries on.", primary: true, onSelect: () => answer(pending, "save") },
            { label: "Don't save", danger: true, hint: "Carries on and loses the unsaved changes.", onSelect: () => answer(pending, "discard") },
            { label: "Cancel", hint: "Goes back to the project.", onSelect: () => answer(pending, "cancel") },
          ]}
          onDismiss={() => answer(pending, "cancel")}
        />
      )}
    </>
  );

  return { perform, dialogs, cancelDialog, retryDialog, modalOpen: pending !== null || recovery !== null || exporting, autosavedAt };
}
