import { useLayoutEffect, useRef, useState } from "react";
import { ListPicker } from "../layout/ListPicker";
import { isProjectReplacing } from "../project/replacement";
import { endPatternDrag, PATTERN_DRAG_TYPE, startPatternDrag } from "./patternDrag";
import type { PatternPicker } from "./usePatterns";
import "./rail.css";

export function PickerRail({ picker }: { picker: PatternPicker }) {
  const { state, loading, message, act } = picker;
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const busy = Boolean(state.pending) || picker.modePending || loading;
  const startedDrag = useRef<ReturnType<typeof startPatternDrag> | null>(null);
  useLayoutEffect(() => {
    const drag = startedDrag.current;
    if (drag && (busy || !drag.element.isConnected || drag.payload.generation !== state.canonical?.generation)) {
      endPatternDrag(drag);
      startedDrag.current = null;
    }
  }, [busy, state.canonical]);
  useLayoutEffect(() => () => endPatternDrag(startedDrag.current), []);
  const selected = state.canonical?.selected;
  const focusSelected = () => list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
  return <aside className="pattern-rail" aria-label="Patterns" aria-busy={busy}>
    <header className="pattern-rail-head"><h2>Patterns</h2>
      <button type="button" disabled={busy || !state.canonical} onClick={() => { void act({ kind: "create", name: "New pattern" }); }}
        data-hint="Creates a new pattern without starting playback.">New</button></header>
    {loading && <p role="status">Loading patterns…</p>}
    <ul ref={list} className="pattern-rail-list" onKeyDown={(event) => {
      if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button[data-pattern]') ?? []);
      const index = buttons.indexOf(event.target);
      const next = event.key === "ArrowDown" ? Math.min(index + 1, buttons.length - 1) : event.key === "ArrowUp" ? Math.max(0, index - 1) : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : null;
      if (next !== null) { event.preventDefault(); buttons[next]?.focus(); }
    }}>
      {state.canonical?.patterns.map((pattern) => <li key={pattern.id}>
        <button type="button" data-pattern={pattern.id} aria-current={pattern.id === selected ? "true" : undefined}
          disabled={busy} draggable={!busy} onDragStart={(event) => {
            if (busy || !state.canonical || isProjectReplacing()) { event.preventDefault(); return; }
            const payload = { generation: state.canonical.generation, pattern: pattern.id };
            event.dataTransfer.effectAllowed = "copy";
            event.dataTransfer.setData(PATTERN_DRAG_TYPE, JSON.stringify(payload));
            startedDrag.current = startPatternDrag(event.currentTarget, payload);
          }} onDragEnd={(event) => {
            const drag = startedDrag.current;
            if (drag?.element !== event.currentTarget) return;
            endPatternDrag(drag);
            startedDrag.current = null;
          }} onClick={() => { void act({ kind: "select", pattern: pattern.id }); }}
          data-hint="Selects this pattern for the rack and piano roll.">{pattern.name}</button>
      </li>)}
    </ul>
    <div className="pattern-rail-actions">
      <button type="button" disabled={busy || selected === undefined} onClick={() => { if (selected !== undefined) void act({ kind: "duplicate", pattern: selected }); }}>Duplicate</button>
      <button type="button" disabled={busy || selected === undefined} onClick={() => {
        const pattern = state.canonical?.patterns.find((item) => item.id === selected);
        if (pattern) setEditing({ id: pattern.id, name: pattern.name });
      }}>Rename</button>
    </div>
    {editing && <form className="pattern-rail-rename" onSubmit={(event) => {
      event.preventDefault(); const captured = editing;
      if (!captured.name.trim()) return;
      void act({ kind: "rename", pattern: captured.id, name: captured.name.trim() }).then((accepted) => {
        if (accepted) { setEditing(null); focusSelected(); }
      });
    }}>
      <label>Pattern name<input autoFocus value={editing.name} disabled={busy} onChange={(event) => setEditing({ ...editing, name: event.target.value })}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setEditing(null); focusSelected(); } }} /></label>
      <button type="submit" disabled={busy || !editing.name.trim()}>Save name</button>
      <button type="button" onClick={() => { setEditing(null); focusSelected(); }}>Cancel</button>
    </form>}
    {state.pending && <p role="status">Updating patterns…</p>}
    {message && <p role="alert">{message}</p>}
    <button type="button" disabled={busy} onClick={() => { void picker.reload(); }}>Refresh patterns</button>
  </aside>;
}

const MODE_OPTIONS = [{ id: "pattern", name: "Pattern" }, { id: "song", name: "Song" }];

export function PatternModeControls({ picker }: { picker: PatternPicker }) {
  const pattern = picker.state.canonical?.patterns.find((item) => item.id === picker.state.canonical?.selected);
  let reason: string | undefined;
  if (picker.modePending) reason = "Wait for the playback mode to finish changing.";
  else if (picker.state.pending) reason = "Wait for the pattern edit to finish.";
  else if (picker.mode === null) reason = "Playback mode is loading.";
  return <div className="pattern-mode-controls">
    <div className="pattern-mode-field">
      <span>Playback</span>
      <ListPicker label="Playback mode" options={MODE_OPTIONS} value={picker.mode} placeholder="Loading…"
        disabled={reason !== undefined} reason={reason}
        onCommit={(id) => { if (id === "pattern" || id === "song") void picker.changeMode(id); }} />
    </div>
    <span className="pattern-current" title={pattern?.name} role={picker.modePending ? "status" : undefined}>
      {picker.modePending ? "Changing mode…" : pattern?.name ?? "Loading patterns…"}
    </span>
  </div>;
}
