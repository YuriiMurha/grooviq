import { useFindGroup, type Command } from "../find/bindings";
import { memo, useCallback, useEffect, useEffectEvent, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, Ref, RefObject } from "react";
import { historyDragActive } from "../project/noteHistory";
import { isTypingTarget, modalIsOpen } from "../project/shortcuts";
import { allowPanelStep, placementEscape } from "./placement";
import { hitStepGridDrop } from "./soundDropTargets";
import { Menu } from "../kit/Menu";
import { Glyph } from "./Glyph";
import { BrowserModel, busy, categories, nameParts, peakHeight, soundName, time, visibleRange } from "./browser";
import { folderAction, problem, starterRoot } from "./folderHelp";
import type { Detail, Folder, Sound } from "./browser";
import type { StartDrag } from "./soundDrag";
import "./browser.css";

export type Density = "compact" | "roomy";

function useDetailRequest(model: BrowserModel, sound: Sound, unavailable: boolean) {
  useEffect(() => {
    if (!unavailable) return model.details.request(sound);
  }, [model, sound, unavailable]);
}

const Wave = memo(function Wave({ detail, large = false }: { detail?: Detail; large?: boolean }) {
  if (detail === "online") return <span className="sb-cloud" title="Only in the cloud"><Glyph name="cloud" /></span>;
  if (!detail || detail === "unreadable") return <span className="sb-unavailable" aria-hidden="true">—</span>;
  const peaks = detail.peaks;
  const bars = Math.min(large ? 106 : 29, peaks.length);
  const path = Array.from({ length: bars }, (_, i) => {
    const start = Math.floor(i * peaks.length / bars);
    const end = Math.floor((i + 1) * peaks.length / bars);
    const h = peakHeight(peaks, start, end);
    return `M${2 * i + 1} ${12 - h}v${2 * h}`;
  }).join("");
  return <svg className="sb-wave" aria-hidden="true" preserveAspectRatio="none" viewBox={`0 0 ${bars * 2} 24`}>
    <path d={path} stroke="currentColor" strokeWidth="1.25" />
  </svg>;
});

function duration(detail?: Detail) {
  if (typeof detail === "object") return time(detail.seconds);
  return detail === "online" ? "Cloud" : "—";
}

function Row({ model, sound, index, id, pitch, inView }: {
  model: BrowserModel; sound: Sound; index: number; id: string; pitch: number; inView: boolean;
}) {
  const missing = model.folder?.status === "missing";
  useDetailRequest(model, sound, missing || !inView);
  const detail = missing || !inView ? undefined : model.details.get(sound);
  const name = soundName(sound.name);
  const [start, end] = useMemo(() => nameParts(name), [name]);
  const selected = model.isSelected(sound);
  const playing = selected && model.playing;

  return (
    <div className="sb-row" role="option" aria-selected={selected}
      id={id} aria-posinset={index + 1} aria-setsize={model.resultSize}
      data-index={index} data-active={model.active === index} data-playing={playing} style={{ top: index * pitch }}
      aria-label={[name, sound.folder, duration(detail), playing && "Playing"].filter(Boolean).join(", ")}
      title={sound.folder ? sound.folder + " / " + name : name}
      onClick={() => model.audition(index, true)}>
      <span className="sb-name" dir="auto">
        {playing && <Glyph name="square" />}
        <span>{start}</span>{end && <span>{end}</span>}
      </span>
      <span className="sb-path">{sound.folder || model.folder?.name}</span>
      <Wave detail={detail} />
      <span className="sb-time">{duration(detail)}</span>
    </div>
  );
}

function Results({ model, list, pitch }: {
  model: BrowserModel; list: RefObject<HTMLDivElement | null>; pitch: number;
}) {
  const id = useId();
  const generation = model.generation;
  const [viewport, setViewport] = useState({ top: 0, height: 0, generation });
  const top = viewport.generation === generation ? viewport.top : 0;
  const { first, end } = visibleRange(model.count, top, viewport.height, pitch);
  const active = model.active;
  const visible = active >= first && active < end && model.row(active);


  useLayoutEffect(() => {
    const element = list.current!;
    element.scrollTo(0, 0);
    const resize = new ResizeObserver(() => setViewport({ top: element.scrollTop, height: element.clientHeight, generation }));
    resize.observe(element);
    return () => resize.disconnect();
  }, [list, generation]);
  useEffect(() => model.range(first, end), [model, first, end, generation]);
  useLayoutEffect(() => {
    if (active < 0) return;
    const element = list.current!;
    const y = active * pitch;
    if (y < element.scrollTop) element.scrollTo(0, y);
    else if (y + pitch > element.scrollTop + element.clientHeight) element.scrollTo(0, y + pitch - element.clientHeight);
  }, [active, pitch, list, viewport.height]);

  function key(event: KeyboardEvent) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const page = Math.max(1, Math.floor(viewport.height / pitch) - 1);
    const targets: Record<string, number> = {
      ArrowDown: active + 1, ArrowUp: active - 1, PageDown: active + page, PageUp: active - page,
      Home: 0, End: model.count - 1,
    };
    if (event.key in targets) model.move(Math.max(0, Math.min(model.count - 1, targets[event.key])), event.repeat);
    else if (event.key === "Enter") {
      model.enter(false, event.repeat);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div ref={list} role="listbox" data-project-keys="" aria-label="Sounds" aria-busy={model.loading}
      aria-activedescendant={visible ? id + active : undefined} tabIndex={0} className="sb-results"
      onKeyDown={key}
      onKeyUp={e => { if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"].includes(e.key)) model.release(); }}
      onMouseDown={event => {
        if (event.button === 0) event.currentTarget.focus({ preventScroll: true });
      }}
      onScroll={event => {
        const { scrollTop, clientHeight } = event.currentTarget;
        setViewport({ top: scrollTop, height: clientHeight, generation });
      }}>
      <div style={{ height: model.count * pitch }} className="sb-track" role="presentation">
        {Array.from({ length: Math.max(0, end - first) }, (_, n) => {
          const index = first + n;
          const sound = model.row(index);
          return sound && <Row key={sound.id} model={model} sound={sound} index={index} id={id + index} pitch={pitch}
            inView={index * pitch < top + viewport.height && (index + 1) * pitch > top} />;
        })}
      </div>
    </div>
  );
}

function Preview({ model, sound, list }: { model: BrowserModel; sound: Sound; list: RefObject<HTMLDivElement | null> }) {
  const missing = model.unavailable;
  const name = soundName(sound.name);
  useDetailRequest(model, sound, missing);
  const detail = model.selectedDetail;
  const unavailable = missing || typeof detail === "string";
  const action = model.playing ? "Stop preview" : "Play preview";
  return (
    <section className="sb-preview" aria-label="Preview">
      <div className="sb-controls">
        <button type="button" className="sb-icon sb-listen" aria-label={action} title={action}
          disabled={!model.playing && unavailable} onClick={() => model.playing ? model.stop() : model.listen(sound)}>
          <Glyph name={model.playing ? "square" : "play"} />
        </button>
        <div className="sb-caption">
          <strong dir="auto" title={name}>{name}</strong>
          <span dir="auto" title={sound.folder}>{sound.folder || model.folders.find(f => f.id === sound.root)?.name}</span>
        </div>
        <button type="button" className="sb-icon sb-add" title={model.enterAdds ? "Add to rack · Enter" : "Add to rack"}
          onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
          aria-label="Add to rack" disabled={!model.canPlace} onClick={event => {
            list.current?.focus({ preventScroll: true });
            model.addClick(event.detail);
          }}>
          <Glyph name="plus" />
        </button>
      </div>
      {!unavailable && <div className="sb-detail">
        <Wave detail={detail} large />{detail && <span>{duration(detail)}</span>}
      </div>}
    </section>
  );
}

function Announcements({ folder, model }: { folder: Folder; model: BrowserModel }) {
  const [settled, setSettled] = useState("");
  const count = model.count;
  const pending = model.loading || model.hasMore || busy(folder) || !!model.error;
  const generation = model.generation;
  useEffect(() => {
    if (pending) return;
    const timer = setTimeout(() => setSettled(count.toLocaleString("en-US") + (count === 1 ? " sound" : " sounds")), 350);
    return () => clearTimeout(timer);
  }, [count, generation, pending]);
  return <div className="sb-announce">
    <span role="status">{folder.status === "scanning" ? "Scanning" : problem(folder)}</span>
    <span role="status">{settled}</span>
  </div>;
}

type RecoveryAction = "refresh" | "cancel" | "choose";

function Recovery({ action, target, folder, run }: {
  action: RecoveryAction;
  target?: Folder;
  folder?: Folder;
  run: (action: RecoveryAction, target?: Folder) => void;
}) {
  if (action !== "choose" && (!target || target.id === starterRoot)) return null;
  const label = action === "choose" ? "Add folder" : action === "cancel" ? "Cancel scan" :
    target && target.id !== folder?.id ? "Refresh “" + target.name + "”" : "Refresh folder";
  return <button type="button" className="sb-recover" key={action + target?.id + ":" + target?.revision}
    onClick={() => run(action, target)}>{label}</button>;
}

function Folders({ model, folder }: { model: BrowserModel; folder: Folder }) {
  const starter = folder.id === starterRoot;
  const scanning = busy(folder);
  const action = scanning ? "Cancel scan" : "Refresh folder";
  const help = folderAction(folder);
  return (
    <div className="sb-folders" data-starter={starter || undefined}>
      <Menu<string> label="Sound folders" title={folder.name} triggerClass="sb-picker"
        items={[
          ...model.folders.map(f => ({ action: String(f.id), label: f.name, icon: "folder-open" as const,
            shortcut: f.status === "missing" ? "Missing" : f.sounds.toLocaleString("en-US") })),
          ...(starter ? [] : [{ action: "remove", label: "Remove from library", icon: "x" as const }]),
        ]}
        onAction={choice => {
          if (choice === "remove") void model.manage("remove");
          else model.selectFolder(Number(choice));
        }}>
        <Glyph name="folder-open" /><span>{folder.name}</span>
      </Menu>
      {!starter && help !== "refresh" && help !== "cancel" && <button type="button" className="sb-icon" title={action} aria-label={action}
        onClick={() => void model.manage(scanning ? "cancel" : "refresh", folder)}>
        <Glyph name={scanning ? "x" : "refresh-cw"} />
      </button>}
    </div>
  );
}

// A double click lands on the uncovered grid after its first hit closes Sounds.
function guardSecondPress({ clientX, clientY, timeStamp }: PointerEvent) {
  function next(event: PointerEvent) {
    clearTimeout(timer);
    if (!event.isPrimary || event.button !== 0 || event.timeStamp - timeStamp > 500 ||
      Math.hypot(event.clientX - clientX, event.clientY - clientY) > 5) return;
    event.preventDefault();
    event.stopPropagation();
  }
  const timer = setTimeout(() => document.removeEventListener("pointerdown", next, true), 500);
  document.addEventListener("pointerdown", next, { capture: true, once: true });
}

// The workspace and the panel share one model so a drop and Enter go
// through the same placement guard, even when the overlay is hidden.
export function SoundBrowser({ model, narrow, density = "compact", closeRow, startDrag, cancelDrag, focusRef }: {
  focusRef?: Ref<() => void>;
  model: BrowserModel; narrow: boolean; density?: Density; startDrag?: StartDrag; cancelDrag?: () => boolean; closeRow?: () => void;
}) {
  useSyncExternalStore(model.subscribe, model.snapshot);
  useEffect(() => model.connect(), [model]);
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const shield = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const addFolder = useRef<HTMLButtonElement>(null);
  const hadFolder = useRef(false);
  const open = !narrow || expanded;
  const folder = model.folder;
  const starterOnly = folder?.id === starterRoot && model.folders.length === 1;
  const status = folder && problem(folder);
  const alert = model.alert;
  const help = folder && folderAction(folder);
  const showEmpty = folder?.status === "ready" && !model.count && !model.loading && !alert?.text &&
    (!status || (model.filtered && folder.sounds > 0));
  const clearable = model.filtered && !!folder?.sounds;
  const inlineAdd = help === "choose" || alert?.action === "choose" || (showEmpty && !clearable);

  const recover = (action: RecoveryAction, target?: Folder) => {
    search.current?.focus({ preventScroll: true });
    void model.manage(action, target);
  };
  const pitch = density === "compact" ? 34 : 50;
  const panelId = useId();

  useFindGroup("folders", () => {
    const current = model.folder;
    const show = () => { if (!open) setExpanded(true); else (search.current ?? addFolder.current)?.focus(); };
    function row(id: string, label: string, selector: string, run: () => void, disabled?: string): Command {
      return { id: "folders/" + id, label, aliases: ["sounds", "library"], icon: "folder-open", place: "Sounds",
        anchor: () => open ? panel.current?.querySelector(selector) ?? null : trigger.current,
        reveal: open ? undefined : show, disabled, run: () => { show(); run(); } };
    }
    const scanning = current && busy(current);
    return [
      row("add", "Add folder", ".sb-choose, [title='Add folder']", () => void model.manage("choose")),
      ...model.folders.map(f => row(String(f.id), "Open folder " + f.name, ".sb-picker",
        () => model.selectFolder(f.id), f.id === current?.id ? "This folder is open now." : undefined)),
      row("scan-" + current?.id, scanning ? "Cancel scan of " + current.name : "Refresh folder" + (current ? " " + current.name : ""),
        ".sb-folders > .sb-icon", () => void model.manage(scanning ? "cancel" : "refresh"), current ? undefined : "Add a folder first."),
    ];
  });
  useImperativeHandle(focusRef, () => () => {
    if (open) (search.current ?? addFolder.current)?.focus();
    else setExpanded(true);
  }, [open]);

  useLayoutEffect(() => {
    const focus = document.activeElement;
    if (hadFolder.current && !folder && (focus === document.body || panel.current?.contains(focus))) {
      addFolder.current?.focus();
    }
    if (!hadFolder.current && folder && narrow && expanded && focus === document.body) {
      search.current?.focus();
    }
    hadFolder.current = !!folder;
  }, [folder, narrow, expanded]);

  useLayoutEffect(() => {
    if (!open) model.stop();
    model.host.setOpen?.(open);
  }, [model, open]);

  const close = useCallback(() => {
    model.stop();
    setExpanded(false);
    trigger.current?.focus();
  }, [model]);

  useLayoutEffect(() => {
    if (!expanded || !narrow) return;
    (search.current ?? addFolder.current)?.focus();
    const layer = shield.current!;
    const opening = model.openPanel();
    // Hit-test behind the shield without sending a pointer event to any control.
    function stepAt(e: PointerEvent) {
      const x = e.clientX, y = e.clientY;
      layer.style.pointerEvents = "none";
      try {
        const button = document.elementFromPoint(x, y)?.closest<HTMLButtonElement>("button[data-waiting-step]");
        const owner = button?.parentElement?.dataset.waitingOwner;
        if (button && owner) return { owner, step: Number(button.dataset.waitingStep), add: () => button.click() };
        const hit = hitStepGridDrop({ x, y });
        if (!hit?.empty || hit.destination.kind !== "hit") return null;
        const { generation, patternId, revision } = hit.destination.pattern;
        return { ...hit.empty, owner: [generation, patternId, revision, hit.layout].join(":"), step: hit.destination.step };
      } finally { layer.style.pointerEvents = ""; }
    }
    let down: ReturnType<typeof stepAt> = null;
    function finish(event: PointerEvent) {
      if (!down || !layer.hasPointerCapture(event.pointerId)) return;
      const up = event.type === "pointerup" ? stepAt(event) : null;
      if (up && allowPanelStep(down, up, opening.added)) {
        guardSecondPress(event);
        up.add();
      }
      down = null;
      close();
    }
    function outside(event: Event) {
      if (modalIsOpen() || (event.target instanceof Element && event.target.closest(".find-button"))) return;
      if (event.target === layer && event instanceof PointerEvent && event.isPrimary && event.button === 0 && !down) {
        down = stepAt(event);
        if (allowPanelStep(down, down, opening.added)) {
          event.preventDefault();
          try { layer.setPointerCapture(event.pointerId); } catch { close(); }
          return;
        }
      }
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        model.stop();
        setExpanded(false);
      }
    }
    layer.addEventListener("pointerup", finish);
    layer.addEventListener("pointercancel", finish);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      model.closePanel();
      layer.removeEventListener("pointerup", finish);
      layer.removeEventListener("pointercancel", finish);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [expanded, narrow, model, close]);

  const escape = useEffectEvent((event: globalThis.KeyboardEvent, silenced: boolean) => {
    if (event.key !== "Escape" || event.repeat || event.defaultPrevented || event.isComposing ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || modalIsOpen()) return;
    if (isTypingTarget(event.target, "project") &&
        !(event.target instanceof Element && event.target.closest(".sb-host"))) return;
    const { dismiss } = placementEscape({
      drag: historyDragActive(),
      menu: !!document.querySelector('[role="menu"], [role="dialog"]:not([data-device-window]), [role="listbox"]:not(.sb-results):not([hidden]), .roll-feel[open]'),
      find: false, overlay: narrow && expanded, placement: model.host.active?.(), row: !!closeRow,
      waiting: !!model.selected, preview: silenced,
    });
    if (dismiss === "overlay") close();
    else if (dismiss === "placement") model.cancelPlacement();
    else if (dismiss === "row") closeRow?.();
    else if (dismiss === "waiting" && model.selected) model.putBack(model.selected);
    else if (dismiss || !silenced) return;
    event.preventDefault();
  });
  useEffect(() => {
    // Menus may consume Escape during capture. A press that silenced the
    // preview must never also discard the waiting choice.
    let silenced: globalThis.KeyboardEvent | undefined;
    function capture(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.repeat) return;
      if (model.auditionPending) {
        model.stop();
        silenced = event;
      }
      if (cancelDrag?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    const key = (event: globalThis.KeyboardEvent) => escape(event, silenced === event);
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", key);
    };
  }, [model, cancelDrag]);

  return (
    <div className="sb-host" data-narrow={narrow}
      onMouseDown={event => {
        if (startDrag && event.button === 0 && event.target instanceof Element &&
            !event.target.closest("button") && event.target.closest(".sb-row, .sb-preview")) event.preventDefault();
      }}
      onKeyDown={e => { if (e.key === " " && e.target instanceof Element && e.target.closest("button")) e.stopPropagation(); }}
      onKeyUp={e => { if (e.key === " " && e.target instanceof Element && e.target.closest("button")) e.stopPropagation(); }}
      onPointerDown={event => {
      if (!startDrag || !(event.target instanceof Element) || event.target.closest("button")) return;
      const row = event.target.closest<HTMLElement>(".sb-row");
      const sound = row ? model.row(Number(row.dataset.index)) : event.target.closest(".sb-preview") ? model.card : undefined;
      if (sound) startDrag(event.nativeEvent, event.currentTarget, sound, narrow ? close : undefined);
    }}>
      {narrow && <button type="button" className="sb-icon sb-trigger" aria-controls={open ? panelId : undefined}
        aria-expanded={expanded} ref={trigger} title="Sounds" aria-label="Sounds" onClick={() => expanded ? close() : setExpanded(true)}>
        <Glyph name="audio-waveform" />
      </button>}
      {narrow && expanded && <div aria-hidden="true" className="sb-dismiss" ref={shield}
        onPointerMove={event => {
          const under = document.elementsFromPoint(event.clientX, event.clientY)[1];
          const hint = under?.closest<HTMLElement>("button[data-waiting-step]")?.dataset.hint;
          if (event.currentTarget.dataset.hint === hint) return;
          if (hint) event.currentTarget.dataset.hint = hint;
          else delete event.currentTarget.dataset.hint;
        }} />}
      {open && <aside className="sb-panel" id={panelId} aria-label="Sound browser" ref={panel}
        data-density={density} style={{ "--sb-pitch": pitch + "px" } as React.CSSProperties}>
        <header className="sb-title">
          <Glyph name="audio-waveform" /><h2>Sounds</h2>
          {folder && !inlineAdd && <button type="button" className={starterOnly ? "sb-add-folder" : "sb-icon"} title="Add folder" aria-label="Add folder"
            onClick={() => void model.manage("choose")}><Glyph name="folder-plus" />{starterOnly && "Add folder"}</button>}
          {narrow && <button type="button" className="sb-icon" title="Close" aria-label="Close browser" onClick={close}>
            <Glyph name="x" /></button>}
        </header>
        {folder ? <>
          <div className="sb-tools">
            <div className="sb-search">
              <Glyph name="search" />
              <input aria-label="Search sounds" ref={search} value={model.text} placeholder="Search sounds"
                spellCheck={false} autoComplete="off" onChange={e => model.filter(e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || !model.count) return;
                  if (e.key !== "Enter" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.repeat) return;
                  list.current?.focus({ preventScroll: true });
                  if (e.key === "ArrowUp") model.move(model.count - 1);
                  else model.enter(true);
                }} />
              {model.text && <button type="button" className="sb-icon" aria-label="Clear search" onClick={() => {
                model.filter(""); search.current?.focus();
              }}><Glyph name="x" /></button>}
            </div>
            <Folders model={model} folder={folder} />
            <div className="sb-categories" role="group" aria-label="Category">
              {categories.map(category => <button type="button" key={category} aria-pressed={model.category === category}
                onClick={() => model.filter(model.text, category)}>{category}</button>)}
            </div>
          </div>
          <Announcements folder={folder} model={model} />
          {alert?.action && <div role="alert" className="sb-error sb-help">
            {alert.text}
            <Recovery action={alert.action} folder={folder} target={alert.folder} run={recover} />
          </div>}
          {status && <div className="sb-status" data-busy={busy(folder) && folder.status !== "stalled"}>
            {status}
            {help === "choose" && <details><summary>Details</summary>{folder.limits?.join(", ")}</details>}
            {help && (help !== alert?.action || (help === "refresh" && alert.folder?.id !== folder.id)) &&
              <Recovery action={help} target={folder} folder={folder} run={recover} />}
          </div>}
          <div className="sb-count">
            {model.loading && !model.count ? "Searching…" :
              model.count.toLocaleString("en-US") + (model.hasMore ? "+" : "") +
              (model.count === 1 ? " sound" : " sounds")}
          </div>
          <div className="sb-body">
            <Results model={model} pitch={pitch} list={list} />
            {showEmpty && <div className="sb-nothing">
              {clearable ? <>
                <span>No sounds match. Clear the filters to see the whole folder.</span>
                <button type="button" onClick={() => { model.filter("", "All"); search.current?.focus(); }}>Clear filters</button>
              </> : <>
                <span>Grooviq found no sounds here. Choose a folder with WAV, AIFF, FLAC, MP3 or Ogg files.</span>
                <Recovery action="choose" run={recover} />
              </>}
            </div>}
          </div>
          {model.card && <Preview model={model} sound={model.card} list={list} />}
        </> : <div className="sb-empty">
          <Glyph name="folder-open" />
          <p role={alert?.action === "choose" ? "alert" : undefined}>
            {alert?.action === "choose" ? alert.text : "Browse your own sounds"}
          </p>
          <button type="button" className="sb-choose" ref={addFolder} onClick={() => void model.manage("choose")}>
            <Glyph name="folder-plus" />Add folder
          </button>
        </div>}
        <div role="alert" className="sb-error">{!alert?.action && alert?.text}</div>
      </aside>}
    </div>
  );
}
