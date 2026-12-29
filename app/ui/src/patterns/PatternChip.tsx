import { useFindBindings } from "../find/bindings";
import { flushSync } from "react-dom";
import { useCallback, useEffectEvent, useId, useLayoutEffect, useRef, useState, type DragEvent } from "react";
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
  if (draft && !patterns.some(pattern => pattern.id === draft.id)) setDraft(null);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const drag = useRef<ReturnType<typeof startPatternDrag> | null>(null);
  const endedOutside = useRef(false);
  const lastFocus = useRef<HTMLElement | null>(null);
  const [dismissedLoad, setDismissedLoad] = useState<string | null>(null);
  if (dismissedLoad !== null && dismissedLoad !== loadError) setDismissedLoad(null);
  const id = useId();
  const focusRow = (pattern?: number) => {
    const row = list.current?.querySelector<HTMLButtonElement>(pattern === undefined ? '[aria-current="true"]' : `button[data-pattern="${pattern}"]`);
    (row ?? popup.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? popup.current)?.focus();
  };
  const restoreFocus = useCallback((pattern?: number) => {
    if (nameField.current) nameField.current.focus();
    else focusRow(pattern);
  }, []);
  // Select the original name once. Returning after a refusal keeps the draft's caret.
  useLayoutEffect(() => { nameField.current?.select(); }, [draft?.id]);

  const dismiss = (restore: boolean) => {
    setOpen(null);
    setDraft(null);
    if (restore) trigger.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (open !== "list") return;
    focusRow();
    const outside = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(".find-button")) return;
      if (!drag.current && !anchor.current?.contains(e.target as Node)) dismiss(false);
    };
    // A disconnected source invalidates the Playlist's live drag. Hide the
    // popover while dragging outside, then unmount it at the end of the drag.
    const leave = (e: globalThis.DragEvent) => {
      if (drag.current && !popup.current?.contains(e.target as Node)) {
        endedOutside.current = true;
        setOpen("drag");
      }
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
  const finishDrag = useEffectEvent(() => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    const active = document.activeElement;
    const keepFocus = active !== document.body && !anchor.current?.contains(active);
    if (open === "list" && !endedOutside.current && held.element !== trigger.current) {
      if (!keepFocus) restoreFocus(held.payload.pattern);
    } else dismiss(!keepFocus);
  });
  useLayoutEffect(() => {
    const off = onPatternDragEnd(finishDrag);
    return () => { off(); endPatternDrag(drag.current); };
  }, []);
  useLayoutEffect(() => {
    const held = drag.current;
    if (held && (busy || !held.element.isConnected || held.payload.generation !== bank?.generation)) endPatternDrag(held);
    // Undo or a new bank can remove the focused row without a blur event.
    if (open === "list" && !held && lastFocus.current && !lastFocus.current.isConnected &&
        document.activeElement === document.body) restoreFocus();
  }, [bank, busy, open, restoreFocus]);

  const start = (event: DragEvent<HTMLButtonElement>, pattern: number | undefined) => {
    if (busy || !bank || pattern === undefined || isProjectReplacing()) { event.preventDefault(); return; }
    const payload = { generation: bank.generation, pattern };
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(PATTERN_DRAG_TYPE, JSON.stringify(payload));
    endedOutside.current = false;
    drag.current = startPatternDrag(event.currentTarget, payload);
  };
  const end = (event: DragEvent<HTMLButtonElement>) => {
    if (drag.current?.element === event.currentTarget) endPatternDrag(drag.current);
  };

  const commit = async (action: PickerAction) => {
    if (busy) return;
    const source = popup.current;
    // macOS WebKit can leave focus on the popup when a button is clicked.
    const before = document.activeElement;
    const canRestore = () => {
      const active = document.activeElement;
      return popup.current === source && !drag.current && (!active || active === document.body || active === before);
    };
    const accepted = await act(action);
    if (!source || source !== popup.current) return;
    if (!accepted) {
      if (canRestore()) restoreFocus();
      return;
    }
    if (action.kind === "select") dismiss(true);
    else {
      setDraft(current => current === draft ? null : current);
      // Rename can open in the same popup between the edit and this frame.
      requestAnimationFrame(() => {
        if (canRestore()) restoreFocus();
      });
    }
  };
  const cancelName = () => {
    const pattern = draft?.id;
    setDraft(null);
    focusRow(pattern);
  };
  const show = () => setOpen("list");
  const place = () => trigger.current;
  const disabled = loadError ? "Reload the patterns first." : busy || !bank ? "Wait for the pattern edit to finish." : undefined;
  const perform = (action: PickerAction) => {
    flushSync(show);
    void commit(action);
  };
  useFindBindings({
    patterns: { run: show, anchor: place },
    newPattern: { run: () => perform({ kind: "create", name: "New pattern" }), anchor: place, disabled },
    duplicatePattern: { run: () => current && perform({ kind: "duplicate", pattern: current.id }),
      label: current && `Duplicate pattern ${current.name}`, anchor: place, disabled },
    renamePattern: { run: () => { flushSync(show); if (current) setDraft({ id: current.id, name: current.name }); },
      label: current && `Rename pattern ${current.name}`, anchor: place, disabled },
    ...Object.fromEntries(patterns.map(pattern => ["pattern:" + pattern.id, {
      run: () => perform({ kind: "select", pattern: pattern.id }), label: `Switch to ${pattern.name}`, anchor: place, disabled,
    }])),
  });
  const failure = loadError ?? message;
  const title = current ? `Pattern ${selected + 1} of ${patterns.length} · ${current.name}` : "Patterns";
  const alert = failure && <div role="alert" className="pattern-alert">
    <span>{failure}</span>
    {loadError && <button type="button" className="btn" disabled={busy}
      onClick={() => { trigger.current?.focus(); void picker.reload(); }}>Reload patterns</button>}
    {(!loadError || !open) && <button type="button" className="btn" onClick={() => {
      if (open) focusRow(); else trigger.current?.focus();
      if (loadError) setDismissedLoad(loadError);
      else picker.dismissMessage();
    }}>Dismiss</button>}
  </div>;
  return <div ref={anchor} className="pattern-anchor" onKeyDown={event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.key !== "Escape" || !open || drag.current) return;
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
          if (open === "list") focusRow();
          else setOpen("list");
        }
      }}>
      {failure ? <Icon name="triangle-alert" /> : <i aria-hidden="true" />}
      <span className="pattern-name">{current?.name ?? (loading ? "Loading…" : "Patterns")}</span>
      {current && <span className="pattern-number">{selected + 1}/{patterns.length}</span>}
      <Icon name="chevron-down" size={10} />
    </button>
    {state.pending && <span className="visually-hidden" role="status">Updating patterns…</span>}
    {picker.modePending && <span className="visually-hidden" role="status">Changing mode…</span>}
    {!open && (!loadError || !dismissedLoad) && alert}
    {open && <div id={id} ref={popup} className="pattern-popup" data-find-blocked={draft && !busy ? "Finish the pattern name first." : undefined} role="dialog" aria-label="Patterns" data-project-keys=""
      onFocusCapture={e => { lastFocus.current = e.target; }}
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
        const rows = Array.from(event.currentTarget.children);
        const row = event.target.closest("li");
        if (!row) return;
        const next = patternRow(event.key, rows.length, rows.indexOf(row));
        if (next !== null) {
          event.preventDefault();
          rows[next]?.querySelector<HTMLButtonElement>("button[data-pattern]")?.focus();
        }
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
        <label>Pattern name<input ref={nameField} autoFocus value={draft.name} readOnly={busy}
          onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <button type="submit" className="btn" disabled={busy || !draft.name.trim()}>Save name</button>
        <button type="button" className="btn" onClick={cancelName}>Cancel</button>
      </form>}
    </div>}
  </div>;
}
