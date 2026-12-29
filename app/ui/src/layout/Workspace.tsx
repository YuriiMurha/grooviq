import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { PlayMode, ProjectKey, TimeSignature } from "../api/generated/contract";
import { channelSelect } from "../api/notes";
import { errorText, type ChannelView, type ProjectView } from "../api/project";
import { DeviceWindows } from "../devices/DeviceWindows";
import { useTypingKeyboard } from "../keyboard/useTypingKeyboard";
import type { LiveFrame } from "../live/decode";
import { MixerPanel } from "../mixer/MixerPanel";
import { renderBuiltinInsertEditor } from "../mixer/insertEditorRegistry";
import type { SongReader } from "../transport/songPlayhead";
import { ProjectContext, useProject } from "../project/context";
import { isTypingTarget, modalIsOpen } from "../project/shortcuts";
import { relinkChannel } from "../rack/audioFiles";
import { ChannelRack } from "../rack/ChannelRack";
import { PianoRoll } from "../roll/PianoRoll";
import { acceptedSplit, fitPanelLayout, panelMinimums, type PanelChrome } from "./panelLayout";
import { DEFAULT_PANELS, panelFor, rollTarget, togglePanel, type Panels } from "./panels";
import { SelectionContext, type Selection } from "./selection";

/** What one arrow key moves the splitter by. */
const SPLIT_KEY_STEP = 0.05;

type PanelMeasurement = Readonly<{ height: number; width: number; top: number; left: number; chrome: PanelChrome }>;
type SplitDrag = { pointerId: number; y: number; startHeight: number; lastHeight: number;
  measurement: PanelMeasurement; scrollTop: number; moved: boolean };
const percent = (ratio: number) => Math.round(ratio * 1000) / 10;

function readPanels(viewport: HTMLDivElement | null, area: HTMLDivElement | null): PanelMeasurement | null {
  if (!viewport || !area) return null;
  const box = viewport.getBoundingClientRect();
  const height = (selector: string) => area.querySelector(selector)?.getBoundingClientRect().height ?? 0;
  const body = area.querySelector(".rack-body");
  const padding = body ? getComputedStyle(body) : null;
  return { height: box.height, width: area.getBoundingClientRect().width, top: box.top, left: box.left,
    chrome: { rackHeader: height(".panel-rack .rack-head"), firstRackRow: height(".rack-rows .channel-row"),
      rackPadding: padding ? parseFloat(padding.paddingTop) + parseFloat(padding.paddingBottom) : 0,
      rollHeader: height(".panel-roll > .rack-head"), tools: height(".roll-tools"),
      velocity: height(".roll-lane"), splitter: height(".splitter") } };
}

function sameMeasurement(first: PanelMeasurement, second: PanelMeasurement) {
  return first.height === second.height && first.width === second.width && first.top === second.top && first.left === second.left
    && (Object.keys(first.chrome) as (keyof PanelChrome)[]).every((key) => first.chrome[key] === second.chrome[key]);
}

function usePanelMeasurement(viewport: RefObject<HTMLDivElement | null>, area: RefObject<HTMLDivElement | null>,
  lifetime: string, retireDrag: () => void) {
  const [measurement, setMeasurement] = useState<PanelMeasurement | null>(null);
  useLayoutEffect(() => {
    const root = area.current;
    const container = viewport.current;
    if (!root || !container) return;
    let previous: PanelMeasurement | null = null;
    const measure = (beforePaint: boolean) => {
      const next = readPanels(container, root);
      if (!next || (previous && sameMeasurement(previous, next))) return;
      previous = next;
      retireDrag();
      // ResizeObserver runs before paint. Keep allocation and observed chrome in the
      // same frame without observing the fitted pane/body heights themselves.
      if (beforePaint) flushSync(() => setMeasurement(next));
      else setMeasurement(next);
    };
    const observer = new ResizeObserver(() => measure(true));
    const bind = () => {
      observer.disconnect();
      observer.observe(container);
      for (const node of root.querySelectorAll(".rack-head, .rack-rows > .channel-row:first-child, .roll-tools, .roll-lane, .splitter")) {
        observer.observe(node);
      }
    };
    bind();
    measure(false);
    const onResize = () => measure(true);
    window.addEventListener("resize", onResize);
    // Only structural chrome changes matter: velocity visibility and the first rack
    // row. Note/canvas/selection rendering never enters this observer.
    const structural = new MutationObserver(() => { bind(); measure(true); });
    for (const node of root.querySelectorAll(".roll, .rack-rows")) structural.observe(node, { childList: true });
    return () => { window.removeEventListener("resize", onResize); observer.disconnect(); structural.disconnect(); retireDrag(); };
  }, [viewport, area, lifetime, retireDrag]);
  return measurement;
}

const Rack = memo(ChannelRack);
const Roll = memo(PianoRoll);

// A Playlist acknowledgement republishes the entire view. Require an explicit
// comparison policy for new fields before caching the editors' context.
function compareFields<T>(fields: {
  [K in keyof T]-?: "value" | "ignore" | ((a: T[K], b: T[K]) => boolean);
}) {
  const keys = Object.keys(fields) as (keyof T)[];
  return (a: T, b: T) => {
    if (a === b) return true;
    for (const key of keys) {
      const rule = fields[key];
      if (rule === "ignore" || a[key] === b[key]) continue;
      if (rule === "value" || !rule(a[key], b[key])) return false;
    }
    return true;
  };
}

function sameParameters(a: Record<string, number>, b: Record<string, number>) {
  for (const key in a) if (a[key] !== b[key]) return false;
  for (const key in b) if (!Object.hasOwn(a, key)) return false;
  return true;
}

const sameChannel = compareFields<ChannelView>({
  mixerTrack: "value", mixerNumber: "value",
  id: "value", name: "value", color: "value", kind: "value", roll: "value", missing: "value",
  preset: "value", sampleName: "value", sampleNameBasis: "value", sampleReference: "value",
  sampleFrames: "value", volume: "value", pan: "value", mute: "value", solo: "value",
  choke: "value", sampler: sameParameters, synth: sameParameters,
});

const sameKey = compareFields<ProjectKey>({ root: "value", scale: "value" });

const sameEditorView = compareFields<ProjectView>({
  mixerFallback: "ignore",
  name: "ignore", path: "ignore", dirty: "ignore", autosavedAt: "ignore",
  canUndo: "ignore", canRedo: "ignore", projectCanUndo: "ignore", projectCanRedo: "ignore",
  generation: "value", notesRevision: "value", patternRevision: "value", bpm: "value", recording: "value",
  pattern: compareFields<ProjectView["pattern"]>({
    id: "value", name: "value", swing: "value", steps: "value", cells: "ignore", // covered by notesRevision
  }),
  timeSignature: compareFields<TimeSignature>({ beats: "value", unit: "value" }),
  key: (x, y) => x !== null && y !== null && sameKey(x, y),
  channels: (x, y) => x.length === y.length && x.every((ch, index) => sameChannel(ch, y[index])),
});

function sameEditors(a: ReturnType<typeof useProject>, b: ReturnType<typeof useProject>): boolean {
  if (a.apply !== b.apply || a.run !== b.run || a.runFor !== b.runFor || a.stamp !== b.stamp ||
      a.setView !== b.setView || a.trim !== b.trim || a.publishPatterns !== b.publishPatterns) return false;
  return a.view === b.view || (!!a.view && !!b.view && sameEditorView(a.view, b.view));
}

interface Props {
  picker?: ReactNode;
  playlist?: ReactNode;
  latest: RefObject<LiveFrame | null>;
  sampleRate: number;
  playMode: PlayMode | null;
  songReader?: SongReader;
  onError: (message: string) => void;
  /** The typing keyboard is on. */
  keyboard: boolean;
  /** Changes whenever the transport stops or the project is replaced: held keys are let go. */
  releaseKeys: number;
}

/** The channel rack and the piano roll, stacked, each toggled by its key (F6, F7), with a
 * splitter between them; the selected channel they and the typing keyboard share. */
export function Workspace({ latest, sampleRate, playMode, songReader, onError, keyboard, releaseKeys, picker, playlist }: Props) {
  const project = useProject();
  const { view, runFor, stamp } = project;
  const [editor, setEditor] = useState(project);
  if (!sameEditors(editor, project)) setEditor(project);
  const [panels, setPanels] = useState<Panels>(DEFAULT_PANELS);
  const [playlistVisible, setPlaylistVisible] = useState(false);
  const [mixerVisible, setMixerVisible] = useState(false);
  const [chosen, setChosen] = useState<number | null>(null);
  const mixerId = useId();
  const mixerToggle = useRef<HTMLButtonElement>(null);
  const mixerFocus = useRef<HTMLElement>(null);
  const mixerOpener = useRef<HTMLElement | null>(null);
  const mixerFocusPending = useRef(false);
  const viewport = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const rackPane = useRef<HTMLDivElement>(null);
  const drag = useRef<SplitDrag | null>(null);
  const retireDrag = useCallback(() => { drag.current = null; }, []);

  const ids = useMemo(() => (view?.channels ?? []).map((c) => c.id), [view?.channels]);
  const measurement = usePanelMeasurement(viewport, area,
    `${view?.generation}:${panels.rack}:${panels.roll}:${ids.length}:${playlistVisible}`, retireDrag);
  // The selected channel: the one chosen while it exists, else the first.
  const channel = rollTarget(chosen, ids);
  const selection: Selection = useMemo(() => ({ channel, select: setChosen }), [channel]);

  // The engine plays MIDI input on the selected channel.
  useEffect(() => {
    channelSelect(channel).catch((e: unknown) => onError(errorText(e)));
  }, [channel, onError]);

  useTypingKeyboard(keyboard, channel, onError, { release: releaseKeys, recording: view?.recording ?? false });

  const relink = useCallback(
    (c: ChannelView) => relinkChannel(c, { runFor, stamp }, onError),
    [runFor, stamp, onError],
  );

  const openRoll = useCallback((id: number) => {
    setChosen(id);
    setPanels((p) => ({ ...p, roll: true }));
  }, []);

  const toggleMixer = useCallback((opener?: HTMLElement) => {
    if (!mixerToggle.current) return;
    if (!mixerVisible) {
      const focused = document.activeElement;
      mixerOpener.current = opener ?? (focused instanceof HTMLElement && focused !== document.body ? focused : null);
    }
    mixerFocusPending.current = true;
    setMixerVisible(!mixerVisible);
  }, [mixerVisible]);

  useLayoutEffect(() => {
    if (!mixerFocusPending.current) return;
    mixerFocusPending.current = false;
    if (mixerVisible) {
      mixerFocus.current?.focus({ preventScroll: true });
      return;
    }
    const opener = mixerOpener.current;
    mixerOpener.current = null;
    if (opener?.isConnected) {
      opener.focus({ preventScroll: true });
      if (document.activeElement === opener) return;
    }
    mixerToggle.current?.focus({ preventScroll: true });
  }, [mixerVisible]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const panel = panelFor(e.key);
      if (!panel || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || modalIsOpen()) return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      if (e.repeat) return;
      setPanels((p) => togglePanel(p, panel));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.key !== "F5" && event.key !== "F9") || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || modalIsOpen() || isTypingTarget(event.target)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (event.key === "F9") toggleMixer();
      else setPlaylistVisible((visible) => !visible);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleMixer]);

  const both = panels.rack && panels.roll;
  const layout = measurement ? fitPanelLayout({ viewportHeight: measurement.height, requestedRatio: panels.split, chrome: measurement.chrome }) : null;
  const minimum = measurement ? panelMinimums(measurement.chrome) : null;
  const contentHeight = both ? layout?.contentHeight : measurement && minimum
    ? Math.max(Math.floor(measurement.height), panels.roll ? minimum.roll : panels.rack ? minimum.rack : 0) : undefined;
  const onSplitDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const current = readPanels(viewport.current, area.current);
    const height = rackPane.current?.getBoundingClientRect().height;
    if (!current || height === undefined) return;
    drag.current = { pointerId: e.pointerId, y: e.clientY, startHeight: height, lastHeight: height,
      measurement: current, scrollTop: viewport.current?.scrollTop ?? 0, moved: false };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
  };
  const onSplitMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const current = readPanels(viewport.current, area.current);
    if (!current || !sameMeasurement(d.measurement, current) || d.scrollTop !== viewport.current?.scrollTop) {
      retireDrag();
      return;
    }
    const dy = e.clientY - d.y;
    if (dy === 0 && !d.moved) return;
    const currentLayout = fitPanelLayout({ viewportHeight: current.height, requestedRatio: panels.split, chrome: current.chrome });
    const split = acceptedSplit(currentLayout, (d.startHeight + dy) / currentLayout.contentHeight);
    const target = fitPanelLayout({ viewportHeight: current.height, requestedRatio: split, chrome: current.chrome });
    if (target.rackHeight === d.lastHeight) return;
    d.moved = true;
    d.lastHeight = target.rackHeight;
    setPanels((p) => ({ ...p, split }));
  };
  const onSplitKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    retireDrag();
    const current = readPanels(viewport.current, area.current);
    const height = rackPane.current?.getBoundingClientRect().height;
    if (!current || height === undefined) return;
    const currentLayout = fitPanelLayout({ viewportHeight: current.height, requestedRatio: panels.split, chrome: current.chrome });
    // Start at the fitted bound when compacted, and keep keyboard steps free of pixel rounding.
    const start = acceptedSplit(currentLayout, panels.split);
    const split = acceptedSplit(currentLayout, start + dir * SPLIT_KEY_STEP);
    const target = fitPanelLayout({ viewportHeight: current.height, requestedRatio: split, chrome: current.chrome });
    if (target.rackHeight !== height) setPanels((p) => ({ ...p, split }));
  };

  if (!view) return null;
  const rollChannel = view.channels.find((c) => c.id === channel) ?? null;

  return (
    <SelectionContext.Provider value={selection}>
      <div className="pattern-workspace">
        <div className="mx-workspace-rail">
          {picker}
          <div className="mx-workspace-tools">
            <button
              ref={mixerToggle}
              className="btn mx-workspace-toggle"
              type="button"
              title="Mixer (F9)"
              aria-keyshortcuts="F9"
              aria-expanded={mixerVisible}
              aria-controls={mixerId}
              onClick={(event) => toggleMixer(event.currentTarget)}
            >
              Mixer
            </button>
          </div>
        </div>
        <div className="pattern-workspace-content">
          {playlistVisible && (playlist ?? <section className="pattern-playlist-shell" aria-label="Playlist">
            <h2>Playlist</h2><p>Your patterns are ready. Timeline editing is not available yet. F5 hides the playlist.</p>
          </section>)}
      <ProjectContext.Provider value={editor}>
      <div ref={viewport} className="workspace-viewport" onScroll={retireDrag}>
      <div ref={area} className="workspace" style={{ "--split": `${panels.split * 100}%`,
        "--workspace-content-height": contentHeight === undefined ? "100%" : `${contentHeight}px`,
        "--rack-height": layout ? `${layout.rackHeight}px` : undefined } as CSSProperties}>
        {panels.rack && (
          <div ref={rackPane} className={`panel panel-rack${both ? " split" : ""}`}>
            <Rack songReader={songReader} latest={latest} sampleRate={sampleRate} playMode={playMode} onError={onError} onOpenRoll={openRoll} />
          </div>
        )}
        {both && (
          <div
            className="splitter"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize the channel rack and the piano roll"
            aria-valuenow={percent(layout?.effectiveRatio ?? panels.split)}
            aria-valuemin={percent(layout?.lowerRatio ?? 0)}
            aria-valuemax={percent(layout?.upperRatio ?? 1)}
            aria-valuetext={layout ? `Channel rack ${percent(layout.effectiveRatio)}%, piano roll ${percent(layout.rollHeight / layout.contentHeight)}%` : undefined}
            tabIndex={0}
            data-hint="Drag to share the height between the channel rack and the piano roll."
            onPointerDown={onSplitDown}
            onPointerMove={onSplitMove}
            onPointerUp={() => (drag.current = null)}
            onPointerCancel={() => (drag.current = null)}
            onLostPointerCapture={() => (drag.current = null)}
            onKeyDown={onSplitKey}
          />
        )}
        {panels.roll && (
          <section
            className="panel panel-roll"
            aria-label="Piano roll"
            data-hint={
              rollChannel
                ? `The piano roll for ${rollChannel.name}. F7 closes it, F6 shows or hides the channel rack.`
                : "The piano roll. Add a channel to draw notes for it."
            }
          >
            <header className="rack-head">
              <h2>Piano roll</h2>
              {rollChannel && (
                <span className="meta-chip" style={{ "--ink": `var(--ink-${rollChannel.color + 1})` } as CSSProperties}>
                  <b>{rollChannel.name}</b>
                </span>
              )}
            </header>
            <Roll
              songReader={playMode === "song" ? songReader : undefined}
              channel={rollChannel?.id ?? null}
              latest={latest}
              sampleRate={sampleRate}
              keyboard={keyboard}
              onError={onError}
              releaseKeys={releaseKeys}
            />
          </section>
        )}
        {!panels.rack && !panels.roll && (
          <p className="workspace-empty">F6 shows the channel rack, F7 the piano roll.</p>
        )}
      </div>
      </div>
      </ProjectContext.Provider>
          <div id={mixerId} className="mx-workspace-mixer" hidden={!mixerVisible}>
            {mixerVisible && <MixerPanel focusRef={mixerFocus} latestLive={latest} renderInsertEditor={(editor, trackName) =>
              renderBuiltinInsertEditor(editor, { trackName, bpm: view.bpm, timeSignature: view.timeSignature, sampleRate, latestLive: latest })} />}
          </div>
        </div>
      </div>
      <DeviceWindows generation={view.generation} channels={view.channels} onError={onError} onRelink={relink} />
    </SelectionContext.Provider>
  );
}
