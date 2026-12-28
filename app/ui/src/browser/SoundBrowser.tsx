import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { Menu } from "../kit/Menu";
import { Glyph } from "./Glyph";
import { BrowserModel, busy, categories, nameParts, problem, soundName, time, visibleRange } from "./browser";
import type { BrowserHost, Detail, Folder, Sound } from "./browser";
import "./browser.css";

export type Density = "compact" | "roomy";

function useDetail(host: BrowserHost, sound: Sound, unavailable: boolean) {
  const [detail, setDetail] = useState<Detail>();
  useEffect(() => {
    if (unavailable) return;
    let live = true;
    void host.describe(sound).then(
      result => { if (live) setDetail(result); },
      () => { if (live) setDetail("unreadable"); },
    );
    return () => { live = false; };
  }, [host, sound, unavailable]);
  return unavailable ? undefined : detail;
}

function Wave({ detail, large = false }: { detail?: Detail; large?: boolean }) {
  if (detail === "online") return <span className="sb-cloud" title="Only in the cloud"><Glyph name="cloud" /></span>;
  if (!detail || detail === "unreadable") return <span className="sb-unavailable" aria-hidden="true">—</span>;
  const peaks = detail.peaks;
  const bars = Math.min(large ? 106 : 29, peaks.length);
  const path = Array.from({ length: bars }, (_, i) => {
    const start = Math.floor(i * peaks.length / bars);
    const end = Math.floor((i + 1) * peaks.length / bars);
    let peak = 0;
    for (let j = start; j < end; j++) peak = Math.max(peak, Math.abs(peaks[j]));
    const h = Math.max(0.55, Math.min(1, peak) * 11);
    return `M${2 * i + 1} ${12 - h}v${2 * h}`;
  }).join("");
  return <svg className="sb-wave" aria-hidden="true" preserveAspectRatio="none" viewBox={`0 0 ${bars * 2} 24`}>
    <path d={path} stroke="currentColor" strokeWidth="1.25" />
  </svg>;
}

function duration(detail?: Detail) {
  if (typeof detail === "object") return time(detail.seconds);
  return detail === "online" ? "Cloud" : "—";
}

function Row({ model, sound, index, id, pitch }: {
  model: BrowserModel; sound: Sound; index: number; id: string; pitch: number;
}) {
  const missing = model.folder?.status === "missing";
  const detail = useDetail(model.host, sound, missing);
  const name = soundName(sound.name);
  const [start, end] = useMemo(() => nameParts(name), [name]);
  const selected = model.selected?.id === sound.id;
  const playing = selected && model.playing;

  return (
    <div className="sb-row" role="option" aria-selected={selected}
      id={id} aria-posinset={index + 1} aria-setsize={model.count}
      data-active={model.active === index} data-playing={playing} style={{ top: index * pitch }}
      aria-label={[name, sound.folder, duration(detail), playing && "Playing"].filter(Boolean).join(", ")}
      title={sound.folder ? sound.folder + " / " + name : name}
      onClick={() => model.audition(index, true)}>
      <span className="sb-name">
        {playing && <Glyph name="square" />}
        <span>{start}</span><span>{end}</span>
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
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  const { first, end } = visibleRange(model.count, viewport.top, viewport.height, pitch);
  const active = model.active;
  const visible = active >= first && active < end && model.row(active);


  useLayoutEffect(() => {
    const element = list.current!;
    const resize = new ResizeObserver(() => setViewport({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, [list]);
  useEffect(() => model.range(first, end), [model, first, end]);
  useLayoutEffect(() => {
    if (active < 0) return;
    const element = list.current!;
    const y = active * pitch;
    if (y < element.scrollTop) element.scrollTo(0, y);
    else if (y + pitch > element.scrollTop + element.clientHeight) element.scrollTo(0, y + pitch - element.clientHeight);
  }, [active, pitch, list, viewport.height]);

  function key(event: KeyboardEvent) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
    const page = Math.max(1, Math.floor(viewport.height / pitch) - 1);
    const targets: Record<string, number> = {
      ArrowDown: active + 1, ArrowUp: active - 1, PageDown: active + page, PageUp: active - page,
      Home: 0, End: model.count - 1,
    };
    if (event.key in targets) model.move(Math.max(0, Math.min(model.count - 1, targets[event.key])));
    else if (event.key === "Enter") {
      const sound = model.row(active < 0 ? 0 : active);
      if (sound && !event.repeat) void model.place(sound);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div ref={list} role="listbox" aria-label="Sounds" aria-busy={model.loading}
      aria-activedescendant={visible ? id + active : undefined} tabIndex={0} className="sb-results"
      onKeyDown={key} onMouseDown={event => {
        if (event.button === 0) event.currentTarget.focus({ preventScroll: true });
      }}
      onScroll={event => {
        const { scrollTop, clientHeight } = event.currentTarget;
        setViewport({ top: scrollTop, height: clientHeight });
      }}>
      <div style={{ height: model.count * pitch }} className="sb-track" role="presentation">
        {Array.from({ length: Math.max(0, end - first) }, (_, n) => {
          const index = first + n;
          const sound = model.row(index);
          return sound && <Row key={sound.id} model={model} sound={sound} index={index} id={id + index} pitch={pitch} />;
        })}
      </div>
    </div>
  );
}

function Preview({ model, sound }: { model: BrowserModel; sound: Sound }) {
  const missing = model.folder?.status === "missing";
  const name = soundName(sound.name);
  const detail = useDetail(model.host, sound, missing);
  const unavailable = missing || typeof detail === "string";
  const action = model.playing ? "Stop preview" : "Play preview";
  return (
    <section className="sb-preview" aria-label="Preview">
      <div className="sb-controls">
        <button type="button" className="sb-icon sb-listen" aria-label={action} title={action}
          disabled={unavailable} onClick={() => model.listen(sound)}>
          <Glyph name={model.playing ? "square" : "play"} />
        </button>
        <div className="sb-caption">
          <strong title={name}>{name}</strong>
          <span title={sound.folder}>{sound.folder || model.folder?.name}</span>
        </div>
        <button type="button" className="sb-icon sb-add" title="Add to rack · Enter"
          aria-label="Add to rack" disabled={unavailable || model.placing} onClick={() => void model.place(sound)}>
          <Glyph name="plus" />
        </button>
      </div>
      {!unavailable && <div className="sb-detail"><Wave detail={detail} large /><span>{duration(detail)}</span></div>}
    </section>
  );
}

function Folders({ model, folder }: { model: BrowserModel; folder: Folder }) {
  const scanning = busy(folder);
  const action = scanning ? "Cancel scan" : "Refresh folder";
  return (
    <div className="sb-folders">
      <Menu<string> label="Sound folders" title={folder.name} triggerClass="sb-picker"
        items={[
          ...model.folders.map(f => ({ action: String(f.id), label: f.name, icon: "folder-open" as const,
            shortcut: f.status === "missing" ? "Missing" : f.sounds.toLocaleString("en-US") })),
          { action: "remove", label: "Remove from library", icon: "x" },
        ]}
        onAction={choice => {
          if (choice === "remove") void model.manage("remove");
          else model.selectFolder(Number(choice));
        }}>
        <Glyph name="folder-open" /><span>{folder.name}</span>
      </Menu>
      <button type="button" className="sb-icon" title={action} aria-label={action}
        onClick={() => void model.manage(scanning ? "cancel" : "refresh")}>
        <Glyph name={scanning ? "x" : "refresh-cw"} />
      </button>
    </div>
  );
}

export function SoundBrowser({ host, narrow, density = "compact" }: {
  host: BrowserHost; narrow: boolean; density?: Density;
}) {
  const model = useMemo(() => new BrowserModel(host), [host]);
  useSyncExternalStore(model.subscribe, model.snapshot);
  useEffect(() => model.connect(), [model]);
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = !narrow || expanded;
  const folder = model.folder;
  const status = folder && problem(folder);
  const showEmpty = folder && !model.count && !model.loading && !busy(folder);
  const pitch = density === "compact" ? 34 : 50;
  const panelId = useId();

  function close() {
    setExpanded(false);
    trigger.current?.focus();
  }

  useLayoutEffect(() => {
    if (!expanded || !narrow) return;
    (search.current ?? panel.current?.querySelector<HTMLButtonElement>(".sb-choose"))?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setExpanded(false);
      }
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [expanded, narrow]);

  useEffect(() => {
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.repeat || event.defaultPrevented) return;
      if (model.auditionPending) model.stop();
      else if (narrow && expanded) close();
      else if (model.selected) model.clearSelection();
      else return;
      event.stopPropagation();
      event.preventDefault();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded, narrow, model]);

  return (
    <div className="sb-host" data-narrow={narrow}>
      {narrow && <button type="button" className="sb-icon sb-trigger" aria-controls={open ? panelId : undefined}
        aria-expanded={expanded} ref={trigger} title="Sounds" aria-label="Sounds" onClick={() => setExpanded(!expanded)}>
        <Glyph name="audio-waveform" />
      </button>}
      {open && <aside className="sb-panel" id={panelId} aria-label="Sound browser" ref={panel}
        data-density={density} style={{ "--sb-pitch": pitch + "px" } as React.CSSProperties}>
        <header className="sb-title">
          <Glyph name="audio-waveform" /><h2>Sounds</h2>
          {folder && <button type="button" className="sb-icon" title="Add folder" aria-label="Add folder"
            onClick={() => void model.manage("choose")}><Glyph name="folder-plus" /></button>}
          {narrow && <button type="button" className="sb-icon" title="Close" aria-label="Close browser" onClick={() => { model.stop(); close(); }}>
            <Glyph name="x" /></button>}
        </header>
        {folder ? <>
          <div className="sb-tools">
            <div className="sb-search">
              <Glyph name="search" />
              <input aria-label="Search sounds" ref={search} value={model.text} placeholder="Search sounds"
                maxLength={256} spellCheck={false} autoComplete="off" onChange={e => model.filter(e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || !model.count) return;
                  if (e.key === "Enter" && !e.repeat && model.row(0)) {
                    e.preventDefault();
                    list.current?.focus({ preventScroll: true });
                    void model.place(model.row(0));
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    list.current?.focus({ preventScroll: true });
                    model.move(e.key === "ArrowDown" ? 0 : model.count - 1);
                  }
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
          {status && <div role="status" className="sb-status" data-busy={busy(folder)}>{status}</div>}
          <div className="sb-count" role="status">
            {model.loading && !model.count ? "Searching…" :
              model.count.toLocaleString("en-US") + (model.hasMore ? "+" : "") +
              (model.count === 1 ? " sound" : " sounds")}
          </div>
          <div className="sb-body">
            <Results key={model.generation} model={model} pitch={pitch} list={list} />
            {showEmpty && <div className="sb-nothing">
              {model.filtered ? <>
                <span>No sounds found</span>
                <button type="button" onClick={() => { model.filter("", "All"); search.current?.focus(); }}>Clear filters</button>
              </> : <span>{folder.status === "missing" ? "Waiting for drive" : "No audio files here"}</span>}
            </div>}
          </div>
          {model.selected && <Preview key={model.selected.id} model={model} sound={model.selected} />}
        </> : <div className="sb-empty">
          <Glyph name="folder-open" />
          <p>Browse your own sounds</p>
          <button type="button" className="sb-choose" onClick={() => void model.manage("choose")}>
            <Glyph name="folder-plus" />Add folder
          </button>
        </div>}
        <div role="alert" className="sb-error">{model.error || model.notice}</div>
      </aside>}
    </div>
  );
}
