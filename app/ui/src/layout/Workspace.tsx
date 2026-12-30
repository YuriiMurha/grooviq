import { ErrorArea } from "../kit/ErrorArea";
import { FindButton } from "../find/FindButton";
import { noteCommands } from "../find/notes";
import { useFindBindings, useFindGroup } from "../find/bindings";
import { BrowserResize } from "./BrowserResize";
import { SoundBrowser } from "../browser/SoundBrowser";
import type { SoundPlacement } from "../browser/useSoundPlacement";
import { isCompactWindow } from "./compactWindow";
import { memo, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Icon } from "../kit/icons";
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
import { fitTransport, playlistMinimum } from "./panelLayout";
import { fitRowEditor, revealRow } from "./inlineRack";
import { readEditorHeight, rememberEditorHeight } from "./editorHeight";
import { changePanels, fitWorkspace, INITIAL_WORKSPACE, panelShortcut, workspaceBudget, type PanelAction } from "./workspacePanels";
import { PlaylistVisible } from "./playlistVisibility";
import { TRACK_HEIGHT } from "../playlist/viewport";
import { rollTarget } from "./panels";
import { sizeObserver } from "./sizeObserver";
import { SelectionContext, type Selection } from "./selection";

type PanelMeasurement = Readonly<{
  width: number; height: number; rack: number;
  playlist: number; scrollbar: number; gridBar: number; short: boolean; editorHeight: number;
}>;

/** Watch intrinsic content and the outer viewport, never the panels being sized. */
function usePanelMeasurement(root: RefObject<HTMLDivElement | null>, closedRows: number | null, resizeRack: RefObject<(() => void) | null>) {
  const [size, setSize] = useState<PanelMeasurement | null>(null);
  const refit = useRef<() => void>(null);
  useLayoutEffect(() => {
    const area = root.current;
    if (!area) return;
    const toolbar = area.closest(".app")?.querySelector<HTMLElement>(".toolbar");
    let last: PanelMeasurement | undefined;
    const height = (selector: string) => area.querySelector(selector)?.getBoundingClientRect().height ?? 0;
    const measure = (beforePaint: boolean) => {
      const grid = area.querySelector<HTMLElement>(".rack-grid");
      const gridBar = grid ? grid.offsetHeight - grid.clientHeight : 0;
      const editing = !!area.querySelector(".rack[data-density]");
      const tracks = area.querySelector<HTMLElement>(".playlist-scroll");
      // The folded Playlist stays measurable at its actual width. Include the
      // border and any space taken by a non-overlay horizontal scrollbar.
      const scrollbar = tracks ? tracks.offsetHeight - tracks.clientHeight : 0;
      const playlistChrome = tracks ? height(".playlist-tools") + height(".playlist-error:has(+ .playlist-tools)") +
        height(".playlist-seek-ruler") + height(".playlist-ruler:not(.playlist-seek-ruler)") +
        scrollbar + 1 : 0;
      const playlist = playlistMinimum(playlistChrome);
      const fit = toolbar ? fitTransport(window.innerWidth, area.clientHeight, playlist,
        toolbar.offsetHeight, parseFloat(getComputedStyle(toolbar).getPropertyValue("--toolbar-h")))
        : { short: false, height: area.clientHeight };
      const next = {
        width: window.innerWidth, height: area.clientHeight, rack: editing && last ? last.rack : height(".rack, .panel-rack > .area-error"),
        playlist, scrollbar, gridBar, short: fit.short, editorHeight: fit.height,
      };
      if (last && last.width === next.width && last.height === next.height &&
          last.rack === next.rack && last.playlist === next.playlist && last.short === next.short &&
          last.editorHeight === next.editorHeight && last.scrollbar === scrollbar && last.gridBar === gridBar) return;
      last = next;
      if (beforePaint) flushSync(() => setSize(next));
      else setSize(next);
    };
    const resize = () => {
      // The window breakpoint changes row height. Fit the rows first, then
      // measure the panels in the same event, regardless of mount order.
      if (resizeRack.current) flushSync(resizeRack.current);
      measure(true);
    };
    // A rack resize can also resize the shallower Playlist scroller. Never
    // force that second layout inside a ResizeObserver delivery.
    const observer = sizeObserver(resize);
    observer.observe(area);
    let observed = new Set<Element>();
    const bind = () => {
      // Re-observing an unchanged ancestor during a resize queues another
      // notification that WebKit cannot deliver in the same frame.
      const next = new Set(area.querySelectorAll(".rack, .panel-rack > .area-error, .playlist-tools, .playlist-ruler, .playlist-error:has(+ .playlist-tools)"));
      for (const node of observed) if (!next.has(node)) observer.unobserve(node);
      for (const node of next) if (!observed.has(node)) observer.observe(node);
      observed = next;
    };
    bind();
    refit.current = () => measure(false);
    window.addEventListener("resize", resize);
    const structure = new MutationObserver(() => { watch(); bind(); measure(true); });
    const watch = () => {
      structure.disconnect();
      for (const node of area.querySelectorAll(".playlist, .workspace-playlist, .panel-rack")) {
        structure.observe(node, { childList: true });
      }
    };
    watch();
    return () => { refit.current = null; window.removeEventListener("resize", resize); observer.disconnect(); structure.disconnect(); };
  }, [root, resizeRack]);
  // Fit the intrinsic rack after closing Notes or adding/removing a channel,
  // before ResizeObserver delivers the Playlist's size for the same frame.
  useLayoutEffect(() => {
    if (closedRows !== null) refit.current?.();
  }, [closedRows]);
  return size;
}

const Rack = memo(ChannelRack);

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
  preset: "value", sampleName: "value", sampleNameBasis: "value", sampleReference: "value", sampleRevision: "value",
  sampleFrames: "value", stepAudible: "value", volume: "value", pan: "value", mute: "value", solo: "value",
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
  sounds: SoundPlacement;
  panelControls: HTMLDivElement | null;
  playlist?: ReactNode;
  latest: RefObject<LiveFrame | null>;
  sampleRate: number;
  outputId?: string;
  playMode: PlayMode | null;
  songReader?: SongReader;
  onError: (message: string) => void;
  /** The typing keyboard is on. */
  keyboard: boolean;
  playing: boolean;
  /** Changes whenever the transport stops or the project is replaced: held keys are let go. */
  releaseKeys: number;
}

/** The rack and optional notes sit above one lower panel, Playlist or Mixer. */
export function Workspace({ sounds, latest, sampleRate, outputId, playMode, songReader, onError, keyboard, playing, releaseKeys, panelControls, playlist }: Props) {
  const project = useProject();
  const { view, runFor, stamp, acceptedView } = project;
  const [editor, setEditor] = useState(project);
  if (!sameEditors(editor, project)) setEditor(project);
  const [panels, setPanels] = useState(() => ({ ...INITIAL_WORKSPACE, height: readEditorHeight() }));
  const [previewHeight, setPreviewHeight] = useState<number | null>(null);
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

  const channelKey = useMemo(() => editor.view?.channels.map(c => c.id).join(","), [editor.view?.channels]);
  const ids = useMemo(() => channelKey ? channelKey.split(",").map(Number) : [], [channelKey]);
  const channel = rollTarget(chosen, ids);
  const selection: Selection = useMemo(() => ({ channel, select: setChosen }), [channel]);
  if (panels.open && panels.open.channel !== channel) setPanels(changePanels(panels, { type: "select", channel }));
  const editing = panels.open !== null;
  const mixerVisible = panels.lower === "mixer";
  const size = usePanelMeasurement(area, editing ? null : ids.length, resizeRack);
  const budget = useMemo(() => size && workspaceBudget(panels, size.width, editing ? size.editorHeight : size.height, size.playlist),
    [editing, panels, size]);
  const inline = useMemo(() => budget && fitRowEditor(panels, budget, ids, size?.gridBar, previewHeight),
    [budget, ids, panels, previewHeight, size?.gridBar]);
  const layout = inline ?? (budget && size && fitWorkspace(budget, size.rack));
  const collapsed = budget?.collapsed ?? false;
  const playlistVisible = !mixerVisible && !collapsed;
  const previousChannel = useRef(channel);
  // A note edit republishes the channel array. Only a new position, selection
  // or viewport should take the rack away from the user's manual scroll.
  const revealEditor = useEffectEvent(() => {
    const viewport = area.current?.querySelector<HTMLElement>(".panel-rack");
    if (viewport && inline?.scroll) {
      viewport.scrollTop = revealRow(inline.vertical, viewport.scrollTop, inline.rack - inline.title - inline.footer, inline.inset);
    }
  });

  useLayoutEffect(() => {
    const empty = previousChannel.current !== null && channel === null;
    previousChannel.current = channel;
    if (empty && document.activeElement === document.body) area.current?.querySelector<HTMLElement>(".add-channel")?.focus();
    revealEditor();
  }, [channel, inline?.vertical.open?.top, inline?.vertical.open?.height, inline?.title, inline?.rack, inline?.footer, size?.width]);

  useEffect(() => {
    channelSelect(channel).catch((e: unknown) => onError(errorText(e)));
  }, [channel, onError]);

  useTypingKeyboard(keyboard, channel, onError, { release: releaseKeys, recording: view?.recording ?? false, playing });

  const relink = useCallback(
    (c: ChannelView) => relinkChannel(c, { runFor, stamp, acceptedView }, onError),
    [runFor, stamp, acceptedView, onError],
  );

  const openRoll = useCallback((id: number) => {
    setChosen(id);
    focus.current = "notes";
    setPanels((state) => changePanels(state, { type: "notes", channel: id }));
  }, []);

  const expandRoll = useCallback((id: number) => {
    setChosen(id);
    focus.current = "notes";
    setPanels((state) => changePanels(state, { type: "expand", channel: id }));
  }, []);
  const addChannel = useCallback((id: number, kind: "synth" | "sampler") => {
    setChosen(id);
    focus.current = kind === "synth" ? "notes" : "rack";
    setPanels((state) => changePanels(state, { type: "add", channel: id, kind }));
  }, []);
  const commitHeight = useCallback((height: number) => {
    setPanels((state) => changePanels(state, { type: "resize", height }));
    if (!rememberEditorHeight(height)) onError("Notes resized for this session. Local storage is unavailable.");
  }, [onError]);

  const dispatch = useCallback((action: PanelAction, opener?: HTMLElement) => {
    const next = changePanels(panels, action);
    if (action.type === "mixer") {
      if (next.lower === "mixer") {
        const active = document.activeElement;
        mixerOpener.current = opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
      }
      focus.current = next.lower === "mixer" ? "mixer" : "opener";
    } else if (action.type === "playlist") {
      focus.current = "playlist";
    } else {
      focus.current = next.open ? "notes" : "rack";
    }
    // A repeated F6 still returns the keyboard to the selected channel.
    setPanels(next === panels ? { ...next } : next);
  }, [panels]);

  const generation = view?.generation;
  const openMixerTrack = useCallback((ch: ChannelView, opener: HTMLElement) => {
    if (generation === undefined) return;
    setChosen(ch.id);
    mixerOpener.current = opener;
    focus.current = "mixer";
    setPanels(state => changePanels(state, { type: "mixer", target: { generation, track: ch.mixerTrack } }));
  }, [generation]);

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
      if (opener?.isConnected) opener.focus({ preventScroll: !opener.matches(".mixer-route") });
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
  }, [panels, editing, channel]);

  const handlePanelKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        event.isComposing || modalIsOpen() || isTypingTarget(event.target, "project")) return;
    const action = panelShortcut(event.key, channel, collapsed);
    if (action) {
      event.preventDefault();
      if (!event.repeat) dispatch(action);
    }
  });
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => handlePanelKey(event);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const showPlaylist = () => dispatch({ type: "playlist", collapsed });
  const showMixer = () => dispatch({ type: "mixer" }, mixerToggle.current ?? undefined);
  const narrow = isCompactWindow(size?.width ?? window.innerWidth);
  useFindGroup("roll", editing ? null : () => noteCommands(view?.channels.find(c => c.id === channel)?.name, undefined, !!view?.key));
  const showSounds = () => sounds.focusBrowser.current?.();
  useFindBindings({
    playlist: { run: showPlaylist,
      anchor: () => panelControls?.querySelector('[aria-label="Playlist"]') ?? null },
    mixer: { run: () => mixerVisible ? mixerFocus.current?.focus({ preventScroll: true }) : showMixer(),
      anchor: () => mixerToggle.current },
    rack: { run: () => dispatch({ type: "rack" }), anchor: () => area.current?.querySelector(".rack-head h2") ?? null },
    sounds: { run: showSounds, reveal: narrow ? showSounds : undefined,
      anchor: () => document.querySelector(".sb-search input, .sb-choose") ?? document.querySelector(".sb-trigger") },
  });
  if (!view) return null;

  return (
    <SelectionContext.Provider value={selection}>
      <div className="pattern-workspace" data-short-transport={editing && size?.short || undefined}>
        {panelControls && createPortal(<>
          <div className="mx-workspace-tools" role="group" aria-label="Workspace">
            <button type="button" className="mx-workspace-toggle" aria-label="Playlist" title="Playlist (F5)"
              data-hint="Show the Playlist and focus its timeline (F5)." aria-keyshortcuts="F5"
              aria-pressed={playlistVisible} aria-controls={playlistId}
              onClick={showPlaylist}>
              <Icon name="list-music" /><span>Playlist</span>
            </button>
            <button ref={mixerToggle} type="button" className="mx-workspace-toggle" aria-label="Mixer" title="Mixer (F9)"
              data-hint="Switch between the Mixer and Playlist (F9)." aria-keyshortcuts="F9"
              aria-pressed={mixerVisible} aria-controls={mixerId}
              onClick={showMixer}>
              <Icon name="sliders-vertical" /><span>Mixer</span>
            </button>
          </div>
          <ErrorArea name="Find" resetKey={generation}><FindButton onError={onError} /></ErrorArea>
        </>, panelControls)}
        <ErrorArea inline name="Sounds" resetKey={generation}>
          <BrowserResize viewport={size?.width ?? window.innerWidth} onError={onError}>
            <SoundBrowser model={sounds.model} focusRef={sounds.focusBrowser} narrow={narrow} startDrag={sounds.startDrag}
              cancelDrag={sounds.cancelDrag} closeRow={editing ? () => dispatch({ type: "rack" }) : undefined} />
          </BrowserResize>
        </ErrorArea>
        <div ref={area} className="pattern-workspace-content">
          <ProjectContext.Provider value={editor}>
            <div className="workspace-viewport" style={layout ? { flexBasis: layout.rack } : undefined}>
              <div className="workspace">
                <div className="panel panel-rack" style={{ flex: "1 1 0",
                  "--rack-footer": inline ? `${inline.footer}px` : undefined } as CSSProperties}>
                  <ErrorArea inline name="The channel rack" resetKey={generation}>
                    <Rack sounds={sounds} resizeRef={resizeRack} songReader={songReader} latest={latest} sampleRate={sampleRate} playMode={playMode}
                      onError={onError} onOpenRoll={openRoll} onExpand={expandRoll} onAdded={addChannel} onOpenMixer={openMixerTrack}
                      editor={inline} onPreviewHeight={setPreviewHeight} onCommitHeight={commitHeight}
                      focusNotes={focusNotes} keyboard={keyboard} releaseKeys={releaseKeys} />
                  </ErrorArea>
                </div>
              </div>
            </div>
          </ProjectContext.Provider>
          <div id={playlistId} className="workspace-playlist" hidden={mixerVisible} inert={collapsed}
            style={editing && playlistVisible && size ? { "--playlist-track-min": `${TRACK_HEIGHT + size.scrollbar}px` } as CSSProperties : undefined}>
            <PlaylistVisible.Provider value={playlistVisible}>
              <ErrorArea inline name="The Playlist" resetKey={generation}>{playlist}</ErrorArea>
            </PlaylistVisible.Provider>
          </div>
          {collapsed && (
            <button type="button" className="playlist-restore" title="Playlist (F5)"
              onClick={showPlaylist}>Playlist</button>
          )}
          <div id={mixerId} className="mx-workspace-mixer" hidden={!mixerVisible}>
            {mixerVisible && <ErrorArea inline name="The mixer" resetKey={generation}>
              <MixerPanel key={view.generation} outputId={outputId} sampleRate={sampleRate} openingChannel={channel} availableHeight={layout?.lower} focusRef={mixerFocus} latestLive={latest}
                reveal={panels.mixerTarget}
                renderInsertEditor={(editor, trackName) =>
                  renderBuiltinInsertEditor(editor, { trackName, bpm: view.bpm, timeSignature: view.timeSignature, sampleRate, latestLive: latest })} />
            </ErrorArea>}
          </div>
        </div>
      </div>
      <DeviceWindows generation={view.generation} channels={view.channels} onError={onError} onRelink={relink} />
    </SelectionContext.Provider>
  );
}
