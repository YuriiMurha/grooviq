import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";

export function RecoveryDialog({ savedAt, restore, discard }: {
  savedAt: number;
  restore: () => void;
  discard: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const cancel = () => setConfirming(false);
  const when = new Date(savedAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (confirming) {
    // Remount for safe initial focus and native close. A second click at Discard lands on Cancel.
    return (
      <ConfirmDialog
        key="delete"
        title="Permanently delete this autosave?"
        message={`The autosave from ${when} may be your only copy of these changes. You can’t undo this.`}
        actions={[
          { label: "Delete autosave", danger: true, hint: "Permanently deletes the autosave.", onSelect: discard },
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
      message={`Grooviq closed unexpectedly. Restore the autosave from ${when}?`}
      actions={[
        { label: "Restore", hint: "Opens the autosave with your unsaved changes.", primary: true, onSelect: restore },
        { label: "Discard…", danger: true, hint: "Asks before deleting the autosave.", onSelect: () => setConfirming(true) },
      ]}
    />
  );
}
