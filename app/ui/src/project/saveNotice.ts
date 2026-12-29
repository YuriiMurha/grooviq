import type { Notify } from "../toast/action";

// The save commands and autosave listener reject with strings. Keep the
// original detail with the notice, without exposing it in the short warning.
export function autosaveWarning(message: string) {
  return message.startsWith("Autosave durability is unconfirmed: ")
    ? "Grooviq couldn’t confirm that your autosave is safe. Save a copy of the project now."
    : message;
}

export function saveNotice(toast: Notify, detail: string, current: () => boolean, automatic = false) {
  const message = automatic ? autosaveWarning(detail) :
    detail.startsWith("The previous version could not be backed up, so it was not overwritten: ")
      ? "Grooviq couldn’t make a backup. Your previous file is unchanged. Save your changes under a new name."
      : detail;
  if (message === detail) toast(detail, true);
  else toast(message, true, { label: "Save as…", command: "saveAs", current }, detail);
}
