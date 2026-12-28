import { useState } from "react";
import { formatClock } from "./ago";
import { ConfirmDialog } from "./ConfirmDialog";

export function RecoveryDialog({ savedAt, restore, discard }: {
  savedAt: number;
  restore: () => void;
  discard: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const cancel = () => setConfirming(false);
  if (confirming) {
    // Remount for safe initial focus and native close. A second click at Discard lands on Cancel.
    return (
      <ConfirmDialog
        key="delete"
        title="Permanently delete this autosave?"
        message={`The autosave from ${new Date(savedAt * 1000).toLocaleDateString()} at ${formatClock(savedAt)} may be your only copy of these changes. You can’t undo this.`}
        actions={[
          { label: "Delete autosave", hint: "Permanently deletes the recovered copy.", onSelect: discard },
          { label: "Cancel deletion", hint: "Returns to the recovery options.", primary: true, onSelect: cancel },
        ]}
        onDismiss={cancel}
      />
    );
  }
  return (
    <ConfirmDialog
      key="restore"
      title="Restore your project?"
      message={`Grooviq closed unexpectedly. Restore the project autosaved at ${formatClock(savedAt)}?`}
      actions={[
        { label: "Restore", hint: "Opens the autosaved project, with its unsaved changes.", primary: true, onSelect: restore },
        { label: "Discard…", hint: "Asks before deleting the autosave.", onSelect: () => setConfirming(true) },
      ]}
    />
  );
}
