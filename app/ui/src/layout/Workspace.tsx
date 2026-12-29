import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from "react";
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
import { panelMinimums } from "./panelLayout";
import { changePanels, escapeAction, fitEditors, INITIAL_WORKSPACE, panelShortcut, workspaceBudget, type PanelAction } from "./workspacePanels";
import { PlaylistVisible } from "./playlistVisibility";
import { TRACK_HEIGHT } from "../playlist/viewport";
import { historyDragActive } from "../project/noteHistory";
import { rollTarget } from "./panels";
import { SelectionContext, type Selection } from "./selection";

type PanelMeasurement = Readonly<{
  width: number; height: number; rack: number; scrollbar: number;
  minimum: ReturnType<typeof panelMinimums> | null;
}>;

/** Watch intrinsic content and the outer viewport, never the panels being sized. */
function usePanelMeasurement(root: RefObject<HTMLDivElement | null>, editing: boolean, resizeRack: RefObject<(() => void) | null>) {
  const [size, setSize] = useState<PanelMeasurement | null>(null);
  useLayoutEffect(() => {
    const area = root.current;
    if (!area) return;
    let last: PanelMeasurement | undefined;
    const height = (selector: string) => area.querySelector(selector)?.getBoundingClientRect().height ?? 0;
    const measure = (beforePaint: boolean) => {
      const body = area.querySelector(".rack-body");
      const padding = editing && body ? getComputedStyle(body) : null;
      const tracks = editing ? area.querySelector<HTMLElement>(".playlist-scroll") : null;
      // The folded Playlist stays measurable at its actual width. Include the
      // border and any space taken by a non-overlay horizontal scrollbar.
      const scrollbar = tracks ? tracks.offsetHeight - tracks.clientHeight : 0;
      const playlistChrome = tracks ? height(".playlist-tools") + height(".playlist-error:has(+ .playlist-tools)") +
        height(".playlist-seek-ruler") + height(".playlist-ruler:not(.playlist-seek-ruler)") +
        scrollbar + 1 : 0;
      const minimum = editing ? panelMinimums({
        rackHeader: height(".panel-rack .rack-head"), firstRackRow: height(".channel-row"),
        rackPadding: padding ? parseFloat(padding.paddingTop) + parseFloat(padding.paddingBottom) : 0,
        rollHeader: height(".panel-roll > .rack-head"), tools: height(".roll-tools"),
        velocity: height(".roll-lane"), playlistChrome,
      }) : null;
      const next = { width: window.innerWidth, height: area.clientHeight, rack: height(".rack"), scrollbar, minimum };
      if (last && last.width === next.width && last.height === next.height && last.rack === next.rack &&
          last.scrollbar === scrollbar &&
          last.minimum?.rack === minimum?.rack && last.minimum?.roll === minimum?.roll &&
          last.minimum?.playlist === minimum?.playlist) return;
      last = next;
      if (beforePaint) flushSync(() => setSize(next));
      else setSize(next);
    };
    // A rack resize can also resize the shallower Playlist scroller. Never
    // force that second layout inside a ResizeObserver delivery.
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(area);
    let observed = new Set<Element>();
    const bind = () => {
      // Re-observing an unchanged ancestor during a resize queues another
      // notification that WebKit cannot deliver in the same frame.
      const next = new Set(area.querySelectorAll(".rack, .rack-head, .rack-rows > .channel-row:first-child, .roll-tools, .roll-lane, .playlist-tools, .playlist-ruler, .playlist-error:has(+ .playlist-tools)"));
      for (const node of observed) if (!next.has(node)) observer.unobserve(node);
      for (const node of next) if (!observed.has(node)) observer.observe(node);
      observed = next;
    };
    bind();
    measure(false);
    const resize = () => {
      // The window breakpoint changes row height. Fit the rows first, then
      // measure the panels in the same event, regardless of mount order.
      if (resizeRack.current) flushSync(resizeRack.current);
      measure(true);
    };
    window.addEventListener("resize", resize);
    const structure = new MutationObserver(() => { bind(); measure(true); });
    for (const node of area.querySelectorAll(".roll, .rack, .rack-rows, .playlist")) structure.observe(node, { childList: true });
    return () => { window.removeEventListener("resize", resize); observer.disconnect(); structure.disconnect(); };
  }, [root, editing, resizeRack]);
  return size;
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

/** The rack and optional notes sit above one lower panel, Playlist or Mixer. */
export function Workspace({ latest, sampleRate, playMode, songReader, onError, keyboard, releaseKeys, picker, playlist }: Props) {
  const project = useProject();
  const { view, runFor, stamp } = project;
  const [editor, setEditor] = useState(project);
  if (!sameEditors(editor, project)) setEditor(project);
  const [panels, setPanels] = useState(INITIAL_WORKSPACE);
  const [chosen, setChosen] = useState<number | null>(null);
  const mixerId = useId();
  const playlistId = useId();
  const mixerToggle = useRef<HTMLButtonElement>(null);
  const focusNotes = useRef<() => void>(null);
  const mixerFocus = useRef<HTMLElement>(null);
  const mixerOpener = useRef<HTMLElement | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const resizeRack = useRef<() => void>(null);
  const focus = useRef<"rack" | "notes" | "mixer" | "playlist" | "opener" | null>(null);

  const ids = useMemo(() => (view?.channels ?? []).map((c) => c.id), [view?.channels]);
  const channel = rollTarget(chosen, ids);
  const selection: Selection = useMemo(() => ({ channel, select: setChosen }), [channel]);
  if (panels.open && panels.open.channel !== channel) setPanels(changePanels(panels, { type: "select", channel }));
  const editing = panels.open !== null;
  const mixerVisible = panels.lower === "mixer";
  const size = usePanelMeasurement(area, editing, resizeRack);
  const budget = size && workspaceBudget(panels, size.width, size.height);
  const layout = budget && fitEditors(budget, size.rack, editing ? size.minimum : null);
  const collapsed = layout?.collapsed ?? false;
  const playlistVisible = !mixerVisible && !collapsed;
  const previousChannel = useRef(channel);

  useLayoutEffect(() => {
    const empty = previousChannel.current !== null && channel === null;
    previousChannel.current = channel;
    if (empty && document.activeElement === document.body) area.current?.querySelector<HTMLElement>(".add-channel")?.focus();
    if (!editing) return;
    const viewport = area.current?.querySelector<HTMLElement>(".panel-rack");
    const plate = viewport?.querySelector<HTMLElement>('.channel-name[aria-current="true"]');
    if (!viewport || !plate) return;
    const row = plate.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    // A 30 px name centered in a 31 px row can end on a half pixel.
    if (row.top < box.top) viewport.scrollTop += Math.floor(row.top - box.top);
    else if (row.bottom > box.bottom) viewport.scrollTop += Math.ceil(row.bottom - box.bottom);
  }, [channel, editing, layout?.channels, size?.width]);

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
    focus.current = "notes";
    setPanels((state) => changePanels(state, { type: "notes", channel: id }));
  }, []);

  const dispatch = useCallback((action: PanelAction, opener?: HTMLElement) => {
    const next = changePanels(panels, action);
    if (action.type === "mixer") {
      if (!mixerVisible) {
        const active = document.activeElement;
        mixerOpener.current = opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
      }
      focus.current = mixerVisible ? "opener" : "mixer";
    } else if (action.type === "playlist") {
      focus.current = "playlist";
    } else {
      focus.current = next.open ? "notes" : "rack";
    }
    // A repeated F6 still returns the keyboard to the selected channel.
    setPanels(next === panels ? { ...next } : next);
  }, [mixerVisible, panels]);

  useLayoutEffect(() => {
    const target = focus.current;
    if (!target || !area.current) return;
    focus.current = null;
    const root = area.current;
    if (target === "mixer") {
      mixerFocus.current?.focus({ preventScroll: true });
    } else if (target === "opener") {
      const opener = mixerOpener.current;
      mixerOpener.current = null;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      if (!opener || document.activeElement !== opener) mixerToggle.current?.focus({ preventScroll: true });
    } else if (target === "playlist") {
      root.querySelector<HTMLElement>(".playlist-seek-ruler")?.focus();
    } else if (target === "notes" && editing) {
      focusNotes.current?.();
    } else {
      const button = root.querySelector<HTMLElement>('.channel-name[aria-current="true"], .add-channel');
      if (document.activeElement === button) button?.blur();
      button?.focus();
    }
  }, [panels, editing]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
          modalIsOpen() || isTypingTarget(event.target)) return;
      const action = panelShortcut(event.key, channel, collapsed);
      if (action) {
        event.preventDefault();
        if (!event.repeat) dispatch(action);
      } else if (event.key === "Escape" && editing && !event.repeat) {
        const dismiss = escapeAction(panels, {
          dragging: historyDragActive(),
          menu: !!document.querySelector('[role="menu"], [role="dialog"]:not([data-device-window]), [role="listbox"]:not([hidden]), .roll-feel[open]'),
        });
        if (dismiss !== "row") return;
        event.preventDefault();
        dispatch({ type: "rack" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [channel, collapsed, dispatch, editing, panels]);
  if (!view) return null;
  const rollChannel = view.channels.find((c) => c.id === channel) ?? null;

  return (
    <SelectionContext.Provider value={selection}>
      <div className="pattern-workspace">
        <div className="mx-workspace-rail">
          {picker}
          <div className="mx-workspace-tools">
            <button type="button" className="btn mx-workspace-toggle" title="Playlist (F5)" aria-keyshortcuts="F5"
              aria-pressed={!mixerVisible} aria-controls={playlistId}
              onClick={() => dispatch({ type: "playlist", collapsed })}>Playlist</button>
            <button ref={mixerToggle} type="button" className="btn mx-workspace-toggle" title="Mixer (F9)"
              aria-keyshortcuts="F9" aria-pressed={mixerVisible} aria-controls={mixerId}
              onClick={(event) => dispatch({ type: "mixer" }, event.currentTarget)}>Mixer</button>
          </div>
        </div>
        <div ref={area} className="pattern-workspace-content">
          <ProjectContext.Provider value={editor}>
            <div className="workspace-viewport" style={layout ? { flexBasis: layout.rack } : undefined}>
              <div className="workspace">
                <div className="panel panel-rack" style={layout ? { flexBasis: layout.channels } : undefined}>
                  <Rack resizeRef={resizeRack} songReader={songReader} latest={latest} sampleRate={sampleRate} playMode={playMode}
                    onError={onError} onOpenRoll={openRoll} />
                </div>
                {editing && (
                  <section className="panel panel-roll" aria-label="Piano roll"
                    style={layout ? { minHeight: layout.notes } : undefined}
                    data-hint={`The piano roll for ${rollChannel?.name}. F7 closes it. F6 returns to the rack.`}>
                    <header className="rack-head">
                      <h2>Piano roll</h2>
                      {rollChannel && (
                        <span className="meta-chip" style={{ "--ink": `var(--ink-${rollChannel.color + 1})` } as CSSProperties}>
                          <b>{rollChannel.name}</b>
                        </span>
                      )}
                    </header>
                    <Roll focusRef={focusNotes} songReader={playMode === "song" ? songReader : undefined} channel={rollChannel?.id ?? null}
                      latest={latest} sampleRate={sampleRate} keyboard={keyboard} onError={onError} releaseKeys={releaseKeys} />
                  </section>
                )}
              </div>
            </div>
          </ProjectContext.Provider>
          <div id={playlistId} className="workspace-playlist" hidden={mixerVisible} inert={collapsed}
            style={editing && playlistVisible && size ? { "--playlist-track-min": `${TRACK_HEIGHT + size.scrollbar}px` } as CSSProperties : undefined}>
            <PlaylistVisible.Provider value={playlistVisible}>{playlist}</PlaylistVisible.Provider>
          </div>
          {collapsed && (
            <button type="button" className="playlist-restore" title="Playlist (F5)"
              onClick={() => dispatch({ type: "playlist", collapsed })}>Playlist</button>
          )}
          <div id={mixerId} className="mx-workspace-mixer" hidden={!mixerVisible}>
            {mixerVisible && <MixerPanel key={view.generation} openingChannel={channel} availableHeight={layout?.lower} focusRef={mixerFocus} latestLive={latest}
              renderInsertEditor={(editor, trackName) =>
                renderBuiltinInsertEditor(editor, { trackName, bpm: view.bpm, timeSignature: view.timeSignature, sampleRate, latestLive: latest })} />}
          </div>
        </div>
      </div>
      <DeviceWindows generation={view.generation} channels={view.channels} onError={onError} onRelink={relink} />
    </SelectionContext.Provider>
  );
}
