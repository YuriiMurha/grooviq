import { useLayoutEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { projectSave, projectSaveAs, projectView, transportStop } from "../api/project";
import { settlePattern } from "../api/patterns";
import { settleProjectEdits } from "./pending";

export function RecoveryPage({ reload }: { reload: () => void }) {
  const [status, report] = useState("");
  const [busy, setBusy] = useState(true);
  // Capture the old session's queues before their passive cleanup unregisters them.
  useLayoutEffect(() => {
    void settleProjectEdits().catch(() => false).then(ok => {
      if (!ok) report("Some edits did not go through. Reload to check your song.");
      setBusy(false);
    });
  }, []);
  const store = async () => {
    setBusy(true);
    report("Saving…");
    try {
      if ((await settlePattern()).status === "refused") {
        return report("Some edits did not go through. Check the song before saving.");
      }
      const view = await projectView();
      const path = view.path ?? await save({ title: "Save project as", defaultPath: view.name + ".grooviq",
        filters: [{ name: "Grooviq project", extensions: ["grooviq"] }] });
      if (!path) return report("Save cancelled.");
      const saved = await (view.path === null ? projectSaveAs(path) : projectSave());
      report(saved.dirty ? "New changes still need saving." : "Song saved.");
    } catch { report("Couldn’t save the song. Try again."); }
    finally { setBusy(false); }
  };
  return <main className="area-error">
    <div>Grooviq couldn’t display the workspace. Your song is still open.</div>
    <button autoFocus className="btn" onClick={() => void transportStop().catch(() => report("Couldn’t stop playback."))}>Stop</button>
    <button className="btn primary" disabled={busy} onClick={() => void store()}>Save</button>
    <button className="btn" disabled={busy} onClick={reload}>Reload</button>
    <div role="status">{status}</div>
  </main>;
}
