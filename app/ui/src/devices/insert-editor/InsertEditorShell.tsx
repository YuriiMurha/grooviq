import { useId, type ReactNode } from "react";
import "../devices.css";
import "./insertEditor.css";

type ShellProps = {
  title: string;
  trackName: string;
  actions?: ReactNode;
  display: ReactNode;
  meters?: ReactNode;
  children: ReactNode;
};

/** The Sections layout. The mixer host owns selection, persistence and metering. */
export function InsertEditorShell({ title, trackName, actions, display, meters, children }: ShellProps) {
  const heading = useId();
  return (
    <section className="insert-editor" aria-labelledby={heading}>
      <header className="insert-editor-header">
        <div className="insert-editor-heading">
          <h2 id={heading}>{title}</h2>
          <span title={trackName}>{trackName}</span>
        </div>
        {actions && <div className="insert-editor-actions">{actions}</div>}
      </header>
      <div className={meters ? "insert-editor-display has-meters" : "insert-editor-display"}>
        {display}
        {meters}
      </div>
      <div className="insert-editor-sections">{children}</div>
    </section>
  );
}

type SectionProps = { title: string; className?: string; children: ReactNode };

export function InsertEditorSection({ title, className, children }: SectionProps) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={["dcard", "insert-editor-section", className].filter(Boolean).join(" ")}>
      <h3 className="dcard-title" id={heading}>{title}</h3>
      {children}
    </section>
  );
}
