import { useLayoutEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { appExit, onCloseRequested, projectSave, projectSaveAs, projectView, transportStop } from "../api/project";
import { settlePattern } from "../api/patterns";
import { recoveryClose } from "./closeRequest";
import { settleProjectEdits } from "./pending";

export function RecoveryPage({ reload }: { reload: () => void }) {
  const [status, report] = useState("");
  const [busy, setBusy] = useState(true);
  const [refused, setRefused] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const close = useRef<ReturnType<typeof recoveryClose>>(null);
  // Capture the old session's queues before their passive cleanup unregisters them.
  useLayoutEffect(() => {
    const edits = settleProjectEdits().catch(() => false);
    void edits.then(ok => {
      setRefused(!ok);
      setBusy(false);
    });
    const guard = recoveryClose(edits, () => setConfirm(true), appExit,
      () => report("Couldn’t quit Grooviq. Try again."));
    close.current = guard;
    const off = onCloseRequested(guard.request);
    return () => { guard.stop(); void off.then(stop => stop()); };
  }, []);
  const store = async () => {
    setConfirm(false);
    setBusy(true);
    report("Saving…");
    try {
      if ((await settlePattern()).status === "refused") {
        report("Some edits did not go through. Check the song before saving.");
        return false;
      }
      const view = await projectView();
      const path = view.path ?? await save({ title: "Save project as", defaultPath: view.name + ".grooviq",
        filters: [{ name: "Grooviq project", extensions: ["grooviq"] }] });
      if (!path) { report("Save cancelled."); return false; }
      const saved = await (view.path === null ? projectSaveAs(path) : projectSave());
      report(saved.dirty ? "New changes still need saving." : "Song saved.");
      return !saved.dirty;
    } catch { report("Couldn’t save the song. Try again."); return false; }
    finally { setBusy(false); }
  };
  return <main className="area-error">
    <div>Grooviq couldn’t display the workspace. Your song is still open.</div>
    <button autoFocus className="btn" onClick={() => void transportStop().catch(() => report("Couldn’t stop playback."))}>Stop</button>
    <button className="btn primary" disabled={busy || refused} onClick={() => void close.current?.save(store)}>Save</button>
    <button className="btn" disabled={busy} onClick={reload}>Reload</button>
    <div role="status">
      {refused && <div>Some edits did not go through. Reload to check your song.</div>}
      {status}
      {confirm && <div>Your song has unsaved changes. Save it, or quit without saving.</div>}
    </div>
    {confirm && <button className="btn" onClick={() => close.current?.quit()}>Quit without saving</button>}
  </main>;
}
