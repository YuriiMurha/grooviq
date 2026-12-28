import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutosaveStatus } from "../api/project";
import { formatAgo, formatClock, localTime } from "./ago";
import { ConfirmDialog } from "./ConfirmDialog";

interface Props {
  dirty: boolean;
  /** Not saved to a file yet. */
  untitled: boolean;
  /** Since when the project is clean, in ms. */
  cleanSince: number;
  /** Unix seconds of the last autosave. */
  autosavedAt: number | null;
  backup: AutosaveStatus;
  onSaveAs: () => void;
}

/** Only the elapsed reading needs a clock. A backup warning stays separate from manual saves. */
export function SaveState({ dirty, untitled, cleanSince, autosavedAt, backup, onSaveAs }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [details, setDetails] = useState(false);
  const line = useRef<HTMLSpanElement>(null);
  const restoreProjectFocus = useRef(false);
  const problem = backup.disabled ?? backup.failure;
  const timed = !dirty && !untitled && !problem;

  useEffect(() => {
    if (!timed) return;
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [timed, cleanSince]);

  // If a retry removes the trigger, leave keyboard focus on the project menu.
  useLayoutEffect(() => {
    if (problem || details) return;
    if (restoreProjectFocus.current && document.activeElement === document.body) {
      line.current?.parentElement?.querySelector<HTMLButtonElement>(".project-name")?.focus();
    }
    restoreProjectFocus.current = false;
  }, [details, problem]);

  const text = dirty
    ? problem ? "Edited" : "Unsaved changes"
    : untitled
      ? "Not saved yet"
      : problem ? `Saved ${localTime(cleanSince)}` : `Saved ${formatAgo((now - cleanSince) / 1000)}`;
  const label = backup.disabled ? "Autosave off" : "Autosave failed";
  const dismiss = () => setDetails(false);

  return (
    <>
      <span ref={line} className={dirty ? "save-state dirty" : "save-state"}
        title={autosavedAt === null ? undefined : `Last autosave: ${formatClock(autosavedAt)}`}>
        {text}
      </span>
      {problem && (
        <button className="btn autosave-warning" type="button" aria-haspopup="dialog"
          onFocus={() => { restoreProjectFocus.current = true; }}
          onBlur={(event) => { if (event.relatedTarget && !(event.relatedTarget as Element).closest?.("dialog")) restoreProjectFocus.current = false; }}
          data-hint={problem} onClick={(event) => { event.currentTarget.focus(); setDetails(true); }}>
          <span aria-hidden="true">⚠︎</span> {label}
        </button>
      )}
      {details && (
        <ConfirmDialog
          title={problem ? label : "Autosave is working again"}
          message={problem ? backup.disabled ?? `${problem} Grooviq tries again every minute. Use Save as to save a copy elsewhere.`
            : "Your latest automatic backup succeeded."}
          actions={[
            ...(problem ? [{ label: "Save as…", hint: "Saves the project to another file.", onSelect: () => { dismiss(); onSaveAs(); } }] : []),
            { label: "Close", hint: "Returns to the project.", primary: true, onSelect: dismiss },
          ]}
          onDismiss={dismiss}
        />
      )}
    </>
  );
}
