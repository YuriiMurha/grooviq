import { useId, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { Icon } from "../kit/icons";
import { isProjectReplacing } from "../project/replacement";
import type { PickerAction } from "./lifecycle";
import { endPatternDrag, onPatternDragEnd, PATTERN_DRAG_TYPE, startPatternDrag } from "./patternDrag";
import { patternRow } from "./patternList";
import type { PatternPicker } from "./usePatterns";
import "./patternChip.css";

type Draft = { id: number; name: string };
type Open = "list" | "drag" | null;

export function PatternChip({ picker }: { picker: PatternPicker }) {
  const { state, loading, message, loadError, act } = picker;
  const bank = state.canonical;
  const patterns = bank?.patterns ?? [];
  const selected = patterns.findIndex(pattern => pattern.id === bank?.selected);
  const current = patterns[selected];
  const busy = !!state.pending || picker.modePending || loading;
  const [open, setOpen] = useState<Open>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const drag = useRef<ReturnType<typeof startPatternDrag> | null>(null);
  const id = useId();
  const focusRow = (pattern?: number) => {
    const row = list.current?.querySelector<HTMLButtonElement>(pattern === undefined ? '[aria-current="true"]' : `button[data-pattern="${pattern}"]`);
    (row ?? popup.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? popup.current)?.focus();
  };
  const dismiss = (restore: boolean) => {
    setOpen(null);
    setDraft(null);
    if (restore) trigger.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (open !== "list") return;
    focusRow();
    const outside = (e: Event) => {
      if (!drag.current && !anchor.current?.contains(e.target as Node)) dismiss(false);
    };
    // A disconnected source invalidates the Playlist's live drag. Hide the
    // popover while dragging outside, then unmount it at the end of the drag.
    const leave = (e: globalThis.DragEvent) => {
      if (drag.current && !popup.current?.contains(e.target as Node)) setOpen("drag");
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("dragover", leave, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("dragover", leave, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    const off = onPatternDragEnd(() => {
      if (!drag.current) return;
      drag.current = null;
      dismiss(false);
    });
    return () => { off(); endPatternDrag(drag.current); };
  }, []);
  useLayoutEffect(() => {
    const held = drag.current;
    if (held && (busy || !held.element.isConnected || held.payload.generation !== bank?.generation)) endPatternDrag(held);
  }, [bank, busy]);

  const start = (event: DragEvent<HTMLButtonElement>, pattern: number | undefined) => {
    if (busy || !bank || pattern === undefined || isProjectReplacing()) { event.preventDefault(); return; }
    const payload = { generation: bank.generation, pattern };
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(PATTERN_DRAG_TYPE, JSON.stringify(payload));
    drag.current = startPatternDrag(event.currentTarget, payload);
  };
  const end = (event: DragEvent<HTMLButtonElement>) => {
    if (drag.current?.element === event.currentTarget) endPatternDrag(drag.current);
  };

  const commit = async (action: PickerAction) => {
    if (busy) return;
    const source = popup.current;
    const accepted = await act(action);
    if (!source || source !== popup.current) return;
    if (!accepted) { focusRow(); return; }
    if (action.kind === "select") dismiss(true);
    else {
      setDraft(null);
      requestAnimationFrame(() => { if (popup.current === source) focusRow(); });
    }
  };
  const cancelName = () => {
    const pattern = draft?.id;
    setDraft(null);
    focusRow(pattern);
  };
  const failure = loadError ?? message;
  const title = current ? `Pattern ${selected + 1} of ${patterns.length} · ${current.name}` : "Patterns";
  const alert = failure && <div role="alert" className="pattern-alert">
    <span>{failure}</span>
    {loadError ? <button type="button" className="btn" disabled={busy}
      onClick={() => { trigger.current?.focus(); void picker.reload(); }}>Reload patterns</button> :
      <button type="button" className="btn" onClick={() => {
        if (open) focusRow(); else trigger.current?.focus();
        picker.dismissMessage();
      }}>Dismiss</button>}
  </div>;
  return <div ref={anchor} className="pattern-anchor" onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    if (draft) cancelName();
    else dismiss(true);
  }}>
    <button ref={trigger} type="button" className="pattern-chip" aria-haspopup="dialog" aria-busy={busy}
      aria-expanded={open === "list"} aria-controls={open ? id : undefined} aria-label={title} title={title}
      data-hint={failure ?? "Choose or edit a pattern. Drag it to the Playlist to place a clip."}
      draggable={!busy && !!current} onDragStart={e => start(e, current?.id)} onDragEnd={end}
      onClick={() => open ? dismiss(true) : setOpen("list")}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOpen("list");
        }
      }}>
      {failure ? <Icon name="triangle-alert" /> : <i aria-hidden="true" />}
      <span className="pattern-name">{current?.name ?? (loading ? "Loading…" : "Patterns")}</span>
      {current && <span className="pattern-number">{selected + 1}/{patterns.length}</span>}
      <Icon name="chevron-down" size={10} />
    </button>
    {picker.modePending && <span className="visually-hidden" role="status">Changing mode…</span>}
    {!open && alert}
    {open && <div id={id} ref={popup} className="pattern-popup" role="dialog" aria-label="Patterns"
      aria-busy={busy} tabIndex={-1} data-dragging={open === "drag" || undefined}>
      <div className="pattern-heading"><h2>Patterns</h2>
        <button type="button" className="btn" disabled={busy || !bank} title="New pattern"
          onClick={() => void commit({ kind: "create", name: "New pattern" })}>
          <Icon name="plus" /> New
        </button>
      </div>
      {loading && <p role="status">Loading patterns…</p>}
      {alert}
      <ul ref={list} onKeyDown={event => {
        if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        const buttons = Array.from(list.current!.querySelectorAll<HTMLButtonElement>("button[data-pattern]"));
        const next = patternRow(event.key, buttons.length, buttons.indexOf(event.target));
        if (next !== null) { event.preventDefault(); buttons[next]?.focus(); }
      }}>
        {patterns.map((pattern, index) => <li key={pattern.id}>
          <button type="button" data-pattern={pattern.id} aria-current={index === selected || undefined}
            aria-label={pattern.name} aria-disabled={busy} title={pattern.name}
            data-hint="Select this pattern or drag it to the Playlist."
            draggable={!busy} onDragStart={e => start(e, pattern.id)} onDragEnd={end}
            onClick={() => void commit({ kind: "select", pattern: pattern.id })}>
            <Icon name="grip-vertical" /><span className="pattern-number">{index + 1}</span>
            <span className="pattern-name">{pattern.name}</span>
            {index === selected && <Icon name="check" />}
          </button>
          <button type="button" aria-label={`Duplicate ${pattern.name}`} title="Duplicate pattern" disabled={busy}
            onClick={() => void commit({ kind: "duplicate", pattern: pattern.id })}><Icon name="copy" /></button>
          <button type="button" aria-label={`Rename ${pattern.name}`} title="Rename pattern" disabled={busy}
            onClick={() => setDraft({ id: pattern.id, name: pattern.name })}><Icon name="pen-line" /></button>
        </li>)}
      </ul>
      {draft && <form key={draft.id} onSubmit={event => {
        event.preventDefault();
        if (draft.name.trim()) void commit({ kind: "rename", pattern: draft.id, name: draft.name.trim() });
      }}>
        <label>Pattern name<input autoFocus value={draft.name} readOnly={busy}
          onFocus={event => event.currentTarget.select()} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <button type="submit" className="btn" disabled={busy || !draft.name.trim()}>Save name</button>
        <button type="button" className="btn" onClick={cancelName}>Cancel</button>
      </form>}
    </div>}
  </div>;
}
