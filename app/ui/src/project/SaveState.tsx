import { autosaveWarning } from "./saveNotice";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutosaveStatus } from "../api/project";
import { formatAgo, formatClock } from "./ago";
import { autosaveProblem } from "./autosaveHealth";
import { ConfirmDialog } from "./ConfirmDialog";
import { modalIsOpen } from "./shortcuts";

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
  const reason = autosaveProblem(backup, dirty);
  const problem = reason && autosaveWarning(reason);
  const timed = !dirty && !untitled;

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

  const age = timed ? formatAgo((now - cleanSince) / 1000) : null;
  const text = dirty
    ? problem ? "Edited" : "Unsaved changes"
    : untitled
      ? "Not saved yet"
      : `Saved ${age}`;
  const compactable = timed && !!problem;
  const lastBackup = autosavedAt === null ? undefined : `Last autosave: ${formatClock(autosavedAt)}`;
  const label = backup.disabled ? "Autosave off" : "Autosave failed";
  const dismiss = () => setDetails(false);

  return (
    <>
      <span ref={line} className={dirty ? "save-state dirty" : "save-state"}
        role={compactable ? "timer" : undefined} aria-label={compactable ? text : undefined}
        title={compactable ? [text, lastBackup].filter(Boolean).join("\n") : lastBackup}>
        {compactable ? <><span>Saved</span> <span>{age}</span></> : text}
      </span>
      {problem && (
        <button className="btn autosave-warning" type="button" aria-haspopup="dialog"
          onFocus={() => { restoreProjectFocus.current = true; }}
          onBlur={() => { if (!modalIsOpen()) restoreProjectFocus.current = false; }}
          data-hint={problem} onClick={(event) => { event.currentTarget.focus(); setDetails(true); }}>
          <span aria-hidden="true">⚠︎</span> {label}
        </button>
      )}
      {details && (
        <ConfirmDialog
          title={problem ? label : backup.failure ? "No unsaved changes" : "Autosave is working again"}
          message={problem ? backup.disabled ?? `${problem} Grooviq tries again every minute.`
            : backup.failure ? "The project has no unsaved changes." : "Your latest automatic backup succeeded."}
          actions={[
            ...(problem ? [{ label: "Save as…", hint: "Saves the project to another file.", primary: true, onSelect: () => { dismiss(); onSaveAs(); } }] : []),
            { label: "Close", hint: "Returns to the project.", primary: !problem, onSelect: dismiss },
          ]}
          onDismiss={dismiss}
        />
      )}
    </>
  );
}
