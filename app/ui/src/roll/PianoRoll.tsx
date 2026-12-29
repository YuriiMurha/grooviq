import { captureRollPointer, registerRollCancellation } from "./cancelGesture";
import type { PatternStamp } from "../api/patterns";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { rackColumns } from "../rack/rackLayout";
import { subscribePixelRatioChange, subscribePlaybackStart, subscribeThemeChange } from "../ui/signals";
import { onNotesChanged, notesEdit, patternNotes, type WireNote } from "../api/notes";
import type { ProjectKey } from "../api/project";
import type { LiveFrame } from "../live/decode";
import { useProject } from "../project/context";
import { setRollHistory } from "../project/noteHistory";
import { isProjectReplacing, onProjectReplaceFailed, onProjectReplaced, onProjectReplacing } from "../project/replacement";
import { isTypingTarget, modalIsOpen } from "../project/shortcuts";
import type { SongReader } from "../transport/songPlayhead";
import { displayTicks } from "../transport/position";
import { createCanvasRoll } from "./canvasRoll";
import { CommitQueue, type NotesApi } from "./commitQueue";
import { createRollRenderer, readRollPalette, type RollPalette, type RollRenderer } from "./glRoll";
import { KeyColumn } from "./KeyColumn";
import { copy, duplicate, paste, type Clip } from "./clipboard";
import { drawCursorEdit, drawCursorNote, moveDrawCursor, startDrawCursor, type DrawAction, type DrawCell } from "./drawCursor";
import { describeFocusedNote, describeNotePosition, NoteNavigation, type FocusedNote } from "./noteNavigation";
import { NoteStore, buildInstances } from "./noteStore";
import { useTransformAmounts } from "./useTransformAmounts";
import { RollToolbar } from "./RollToolbar";
import { scaleMask } from "./scales";
import { DEFAULT_GRID, GRIDS, barTicks, gridTicks, snapTick } from "./snap";
import { inOtherEditor, ownsNoteEdits, rollShortcutFor } from "./shortcuts";
import { rollStats } from "./stats";
import { endGesture, moveGesture, startGesture, EDGE_PX, TOOL_BUTTONS, heldNotes, type Gesture, type Pointer, type Step, type Tool, type ToolContext } from "./tools";
import { changed, humanize, quantize, strum } from "./transforms";
import { VelocityLane } from "./VelocityLane";
import { Playhead, clampView, revealNote, toWorld, type NoteBounds, type RollView } from "./view";
import { alignSteps, resizeView, wheelView } from "./stepAxis";

const API: NotesApi = { notesEdit, patternNotes };
/** The counters (`stats.ts`) are kept outside production builds only: there this is a constant
 * `false` and the bundler drops every use. */
const STATS = import.meta.env.MODE !== "production";
/** How long a lost WebGL context may take to come back before the roll moves to 2D for good. */
const RESTORE_WAIT_MS = 2000;
const STEP_TICKS = 240;
const TICKS_PER_WHOLE = 3840;
type FocusReveal = "moved" | "always" | "never";
const EMPTY_HINT = "Click to draw a note, right-click to delete it. F6 goes back to the channel rack.";

/** What Mod+C copied, kept while the roll is closed and reopened. */
let clipboard: Clip | null = null;
interface Props {
  /** Omitted by the standalone editor and renderer benchmarks. */
  rack?: {
    columns: ReturnType<typeof rackColumns>;
    scroller: RefObject<HTMLDivElement | null>;
    left: RefObject<number>;
    toolbar: HTMLElement | null;
    claimEdits: Ref<(pressed?: HTMLElement) => void>;
  };
  /** Opening Notes gives the grid focus without choosing a Draw cell. */
  focusRef?: Ref<() => void>;
  /** The channel being edited. */
  channel: number | null;
  /** The live stream's latest frame, read every animation frame for the playhead. */
  latest?: RefObject<LiveFrame | null>;
  songReader?: SongReader;
  sampleRate?: number;
  /** The typing keyboard is on: the tools' letter shortcuts are off. */
  keyboard?: boolean;
  onError?: (message: string) => void;
  /** The notes commands (the bench passes its own). */
  api?: NotesApi;
  /** Changes on every transport stop and project replacement: a held key lets go. */
  releaseKeys?: number;
}

/** The piano roll: the channel's notes on a WebGL2 canvas (2D without it), edited with five
 * tools, beside a column of keys that plays the channel. */
export function PianoRoll({ channel, rack, focusRef, latest, songReader, sampleRate = 48000, keyboard = false, onError = () => {}, api = API, releaseKeys = 0 }: Props) {
  const { view: project, setView, apply } = useProject();
  const store = useMemo(() => new NoteStore(), []);
  const queue = useMemo(() => new CommitQueue(store, api), [store, api]);
  const navigation = useMemo(() => new NoteNavigation(store, (id) => queue.resolveNoteId(id)), [store, queue]);
  const keyboardHelp = useId();
  const [announcement, setAnnouncement] = useState("");
  const focusedNote = useRef<WireNote | null>(null);
  const focusBounds = useRef<NoteBounds | null>(null);
  const drawCell = useRef<DrawCell | null>(null);
  const drawInput = useRef<"cursor" | "dismissed">("dismissed");
  // The project the roll edits now: every edit carries it, and the engine refuses one made for a
  // project that was replaced since.
  const generation = project?.generation ?? 0;
  useEffect(() => queue.setGeneration(generation), [queue, generation]);
  const patternId = project?.pattern.id ?? 0;
  const report = useRef(onError);
  useEffect(() => {
    report.current = onError;
    queue.setHooks({ onError, onView: setView });
  }, [queue, onError, setView]);

  const [tool, setTool] = useState<Tool>("draw");
  const [gridIndex, setGridIndex] = useState(GRIDS.indexOf(DEFAULT_GRID));
  const [use2d, setUse2d] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [snapScale, setSnapScale] = useState(true);
  const [slide, setSlide] = useState(false);
  const [ghosts, setGhosts] = useState(true);
  const [lane, setLane] = useState(true);
  const [chord, setChord] = useState("");
  const [inversion, setInversion] = useState(0);

  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const ownsEdits = useRef(false);
  const pointerFocus = useRef(false);
  const opening = useRef(false);
  useImperativeHandle(focusRef, () => () => {
    opening.current = true;
    wrap.current?.focus({ preventScroll: true });
    opening.current = false;
  }, []);
  const strip = useRef<HTMLDivElement>(null);
  const renderer = useRef<RollRenderer | null>(null);
  const palette = useRef<RollPalette | null>(null);
  const view = useRef<RollView>({ tickPx: 0.1, keyPx: 14, scrollTick: 0, topKey: 84, width: 0, height: 0 });
  const laneViewChangedRef = useRef<(() => void) | null>(null);
  const [detached, setDetached] = useState(false);
  const linked = useRef(false);
  const setRollView = useCallback((next: RollView, source: "editor" | "wheel" | "rack" = "editor") => {
    const previous = view.current;
    if (linked.current && source !== "rack") {
      if (source === "wheel" || next.scrollTick !== previous.scrollTick) {
        linked.current = false;
        setDetached(true);
      } else {
        // Recentering the keys clamps manual zoom, including on one-step patterns.
        next = { ...next, tickPx: previous.tickPx };
      }
    }
    view.current = next;
    if (previous.scrollTick !== next.scrollTick || previous.tickPx !== next.tickPx) laneViewChangedRef.current?.();
  }, []);
  const drawFrame = useRef<(() => void) | null>(null);
  const dirty = useRef(true);
  const invalidate = useCallback(() => {
    dirty.current = true;
    drawFrame.current?.();
  }, []);
  useLayoutEffect(() => {
    const element = rack?.scroller.current;
    if (!rack || !element || detached) return;
    linked.current = true;
    const align = (left: number) => {
      if (!linked.current) return;
      const next = alignSteps(view.current, rack.columns, left);
      if (next === view.current) return;
      setRollView(next, "rack");
      invalidate();
    };
    align(rack.left.current);
    const scroll = () => align(element.scrollLeft);
    element.addEventListener("scroll", scroll);
    return () => {
      linked.current = false;
      element.removeEventListener("scroll", scroll);
    };
  }, [rack, detached, invalidate, setRollView]);
  const centred = useRef<number | null | undefined>(undefined);
  /** The key the view was centred on, kept in the middle as the roll is resized until the person scrolls or zooms. */
  const centreKey = useRef<number | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const gestureOrigin = useRef<{
    stamp: PatternStamp; selection?: number[]; surface: HTMLCanvasElement; pointerId: number;
  } | null>(null);
  useEffect(() => {
    abandon(store, gesture.current); gesture.current = null; gestureOrigin.current = null;
    store.setSelection([]);
    queue.setPatternId(patternId);
  }, [queue, store, patternId, generation]);

  const lastLength = useRef(STEP_TICKS);
  const tempId = useRef(0);

  const built = useRef<{ version: number; channel: number | null; renderer: RollRenderer | null; ghosts: string }>({ version: -1, channel: null, renderer: null, ghosts: "" });
  // A refetch of the engine's notes must not erase what a held gesture shows.
  useEffect(() => {
    return queue.setHeld(() => {
      const held = heldNotes(gesture.current);
      return held.length ? { add: held, update: [], delete: [] } : null;
    });
  }, [queue]);
  // Undo and redo wait their turn behind this roll's edits; the queue fetches the notes after.
  useEffect(() => setRollHistory({ run: (command) => queue.run(command),
    barrier: (command, activeDrag, accepted) => queue.barrier(command, activeDrag, accepted),
    detachBarriers: () => queue.detachBarriers(),
    invalidateHistory: (stamp) => queue.invalidateHistory(stamp) }), [queue]);
  const pointerTick = useRef<number | null>(null);
  const humanizeSeed = useRef(1);
  const amounts = useTransformAmounts();

  const beats = project?.timeSignature.beats ?? 4;
  const unit = project?.timeSignature.unit ?? 4;
  const sig = useMemo(() => ({ beats, unit }), [beats, unit]);
  const steps = project?.pattern.steps ?? 16;
  const bpm = project?.bpm ?? 120;
  const grid = gridTicks(GRIDS[gridIndex], sig);
  // The draw and pointer handlers read the latest props without re-subscribing.
  const projectKey: ProjectKey | null = project?.key ?? null;
  const inkOf = useMemo(() => {
    const colours = new Map(project?.channels.map((c) => [c.id, c.color]));
    return { sig: project?.channels.map((c) => `${c.id}:${c.color}`).join(",") ?? "", of: (c: number) => colours.get(c) ?? 0 };
  }, [project?.channels]);
  const scene = useRef({
    channel,
    ink: 0,
    sig,
    steps: 16,
    bpm: 120,
    sampleRate,
    tool,
    grid,
    key: null as ProjectKey | null,
    snapScale,
    slide,
    ghosts,
    chord: null as { name: string; inversion: number } | null,
    inkOf,
  });
  const ink = project?.channels.find((c) => c.id === channel)?.color ?? 0;
  useEffect(() => {
    scene.current = {
      channel,
      ink,
      sig,
      steps,
      bpm,
      sampleRate,
      tool,
      grid,
      key: projectKey,
      snapScale,
      slide,
      ghosts,
      chord: chord ? { name: chord, inversion } : null,
      inkOf,
    };
    invalidate();
  }, [bpm, channel, chord, ghosts, grid, ink, inkOf, invalidate, inversion, projectKey, sampleRate, sig, slide, snapScale, steps, tool]);

  const showFocus = useCallback((focus: FocusedNote | null, reveal: FocusReveal = "moved") => {
    const previous = focusedNote.current;
    const note = focus?.note ?? null;
    focusedNote.current = note;
    focusBounds.current = note;
    if (note && reveal !== "never" && (reveal === "always" || previous?.id !== note.id || previous.tick !== note.tick ||
      previous.key !== note.key || previous.length !== note.length)) {
      centred.current = note.channel;
      centreKey.current = null;
      setRollView(revealNote(view.current, note));
    }
    invalidate();
    setAnnouncement(focus ? describeFocusedNote(focus, scene.current.sig) : queue.notesReady ? "No notes." : "Loading notes.");
  }, [invalidate, queue, setRollView]);

  const showDrawFocus = useCallback((reveal: FocusReveal = "moved") => {
    const { channel, grid, sig } = scene.current;
    const currentView = view.current;
    const previous = focusBounds.current;
    focusedNote.current = null;
    focusBounds.current = null;
    invalidate();
    if (drawInput.current !== "cursor") {
      setAnnouncement("Draw cursor hidden. Use an arrow key to resume.");
      return;
    }
    if (channel === null || !queue.notesReady || centred.current === undefined || currentView.width <= 0 || currentView.height <= 0) {
      setAnnouncement(channel === null ? "No channel." : "Loading notes.");
      return;
    }
    const cell = drawCell.current ? moveDrawCursor(drawCell.current, grid, 0, 0) : startDrawCursor(currentView, grid);
    drawCell.current = cell;
    const bounds = { ...cell, length: grid };
    focusBounds.current = bounds;
    if (reveal !== "never" && (reveal === "always" || previous?.tick !== cell.tick ||
      previous.key !== cell.key || previous.length !== grid)) {
      centred.current = channel;
      centreKey.current = null;
      setRollView(revealNote(currentView, bounds));
    }
    const note = drawCursorNote({ store, grid, channel }, cell);
    const item = note ? `note, duration ${note.length} ticks, ${store.isSelected(note.id) ? "selected" : "unselected"}` : "empty";
    setAnnouncement(`Draw cursor, ${describeNotePosition(cell, sig)}, ${item}.`);
  }, [invalidate, queue, setRollView, store]);

  const refreshFocus = useCallback((reveal?: FocusReveal) => {
    if (document.activeElement === wrap.current && !gesture.current) {
      if (scene.current.tool === "draw") showDrawFocus(reveal);
      else showFocus(queue.notesReady ? navigation.current() : null, reveal);
    }
  }, [navigation, queue, showDrawFocus, showFocus]);

  useEffect(() => {
    navigation.reset(channel);
    drawCell.current = null;
    focusBounds.current = null;
  }, [channel, generation, navigation, patternId]);

  // Load and replay can touch the store several times in a single queue turn.
  // Reconcile once, after the visible notes and selection agree.
  useEffect(() => {
    let scheduled = false;
    let active = true;
    const refresh = () => {
      invalidate();
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (active) refreshFocus();
      });
    };
    const unsubscribe = store.subscribe(refresh);
    refresh();
    return () => { active = false; unsubscribe(); };
  }, [channel, generation, grid, invalidate, patternId, refreshFocus, sig.beats, sig.unit, store, tool]);

  // The notes: fetched when the engine's revision moves past the store's, and after a reload.
  const revision = project?.notesRevision;
  useEffect(() => {
    if (revision !== undefined) queue.notesChanged(revision);
  }, [queue, revision]);
  useEffect(() => {
    // Outside the Tauri shell there is nothing to listen to.
    const listening = onNotesChanged((r) => queue.notesChanged(r)).catch(() => null);
    return () => void listening.then((stop) => stop?.());
  }, [queue]);
  // New, Open or Restore: a held gesture is let go unsent, and what the queue holds for this
  // project is dropped (its ids would land on the next project's notes). No gesture starts
  // while it is on its way (see `onPointerDown`).
  useEffect(() => {
    const before = onProjectReplacing(() => {
      abandon(store, gesture.current);
      gesture.current = null;
      gestureOrigin.current = null;
      drawCell.current = null;
      invalidate();
      queue.replacing();
      refreshFocus();
    });
    const after = onProjectReplaced(() => {
      navigation.reset(scene.current.channel);
      queue.reopened();
    });
    const failed = onProjectReplaceFailed(() => queue.reopened());
    return () => {
      before();
      after();
      failed();
    };
  }, [invalidate, store, queue, navigation, refreshFocus]);

  // Another channel: nothing stays selected, and the view centres on its notes once loaded.
  useEffect(() => {
    abandon(store, gesture.current);
    store.setSelection([]);
    centred.current = undefined;
    centreKey.current = null;
    gesture.current = null;
    gestureOrigin.current = null;
  }, [store, channel]);

  // The renderer: WebGL2 first, rebuilt when a lost context comes back; 2D for good if WebGL2
  // gives none or a lost context stays lost.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let wait: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const giveUp = () => { if (active) setUse2d(true); };
    const refreshPalette = () => {
      palette.current = readRollPalette(document.documentElement);
      invalidate();
    };
    const build = () => {
      clearTimeout(wait);
      refreshPalette();
      const made = use2d ? createCanvasRoll(el) : createRollRenderer(el);
      renderer.current = made;
      built.current = { version: -1, channel: null, renderer: made, ghosts: "" };
      if (made) {
        if (STATS) rollStats.renderer = made.kind;
      } else if (!use2d) {
        // Deferred: a state change straight from an effect would render in a cascade.
        queueMicrotask(giveUp);
      }
    };
    const onLost = (e: Event) => {
      e.preventDefault();
      renderer.current = null;
      clearTimeout(wait);
      wait = setTimeout(giveUp, RESTORE_WAIT_MS);
    };
    build();
    const unsubscribeTheme = subscribeThemeChange(refreshPalette);
    el.addEventListener("webglcontextlost", onLost);
    el.addEventListener("webglcontextrestored", build);
    return () => {
      active = false;
      unsubscribeTheme();
      clearTimeout(wait);
      el.removeEventListener("webglcontextlost", onLost);
      el.removeEventListener("webglcontextrestored", build);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [invalidate, use2d]);

  // The size, in CSS pixels; the backing store follows the device pixel ratio in the draw loop.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const v = { ...view.current, width: el.clientWidth, height: el.clientHeight };
      if (centreKey.current !== null) v.topKey = centreKey.current + v.height / v.keyPx / 2;
      const bounds = focusBounds.current;
      setRollView(resizeView(v, bounds, linked.current));
      if (!bounds && drawInput.current === "cursor" && scene.current.tool === "draw") refreshFocus();
      invalidate();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [invalidate, refreshFocus, setRollView]);

  // The draw loop. Motion comes from the animation frame's timestamp, never from a frame count,
  // so it runs the same at any refresh rate.
  useEffect(() => {
    let raf: number | null = null;
    let dpr = 1;
    const schedule = () => {
      if (raf === null) raf = requestAnimationFrame(frame);
    };
    const playhead = new Playhead();
    let seenFrame: LiveFrame | null = null;
    let shownPlayhead: number | null = null;
    let shownEmpty: boolean | null = null;
    let keys = { top: NaN, px: NaN };
    const frame = (now: number) => {
      raf = null;
      const el = canvas.current;
      const r = renderer.current;
      const p = palette.current;
      const s = scene.current;
      if (!el || !r || !p) return;
      let v = view.current;
      if (v.width <= 0 || v.height <= 0) return;

      const w = Math.round(v.width * dpr);
      const h = Math.round(v.height * dpr);
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
        dirty.current = true;
      }

      const b = built.current;
      // Ghosts are in the buffer with their channels' inks: either changing rebuilds it.
      // A drag that snaps each voice to a scale moves keys by more than the shader's one offset,
      // so while one is held the buffer is built with the selection already moved, again only
      // when the snapped delta changes.
      const held = gesture.current;
      const snapped = held?.kind === "move" && s.snapScale && s.key && held.dKey !== 0 ? held : null;
      const ghostKey = `${s.ghosts ? s.inkOf.sig : ""}|${snapped ? `${snapped.dTick}:${snapped.dKey}` : ""}`;
      if (b.version !== store.version || b.channel !== s.channel || b.renderer !== r || b.ghosts !== ghostKey) {
        const moved = snapped ? { dTick: snapped.dTick, dKey: snapped.dKey, scale: s.key } : undefined;
        const { data, count, own } =
          s.channel === null ? { data: new Float32Array(0), count: 0, own: 0 } : buildInstances(store, s.channel, { ghosts: s.ghosts, inkOf: s.inkOf.of, moved });
        r.setNotes(data, count);
        if (STATS) rollStats.bufferBuilds++;
        built.current = { version: store.version, channel: s.channel, renderer: r, ghosts: ghostKey };
        dirty.current = true;
        if (store.revision > 0 && (own === 0) !== shownEmpty) {
          shownEmpty = own === 0;
          setEmpty(shownEmpty);
        }
        // Centre on the channel's notes the first time they are there.
        if (centred.current === undefined && store.revision > 0) {
          let lo = 128;
          let hi = -1;
          for (let i = 0; i < store.count; i++) {
            if (store.channels[i] !== s.channel) continue;
            lo = Math.min(lo, store.keys[i]);
            hi = Math.max(hi, store.keys[i]);
          }
          const mid = hi >= 0 ? (lo + hi + 1) / 2 : 60.5;
          setRollView(clampView({ ...v, topKey: mid + v.height / v.keyPx / 2 }));
          centreKey.current = mid;
          centred.current = s.channel;
          if (drawInput.current === "cursor" && s.tool === "draw") refreshFocus();
          v = view.current;
        }
      }

      // The playhead: the last live frame carried forward by the time since it arrived.
      const live = latest?.current ?? null;
      const loop = s.steps * STEP_TICKS;
      if (live?.playing) {
        // A stopped frame falls through to clear the playhead without queuing a successor.
        schedule();
        if (live !== seenFrame) {
          // In Song mode extrapolate elapsed ticks first. A clip may end before the next packet.
          const origin = songReader ? 0 : Number(displayTicks(live.positionTicks, live.outputLatencyFrames,
            s.bpm, s.sampleRate) % BigInt(Math.max(1, loop)));
          playhead.observe(origin, live.receivedAt ?? now, (s.bpm * 16) / 1000);
          seenFrame = live;
        }
      } else {
        playhead.stop();
      }
      const at = songReader && live?.playing
        ? songReader.read(live, s.bpm, s.sampleRate, playhead.at(now, 0) ?? 0)?.tick ?? null
        : playhead.at(now, loop);
      if (!dirty.current && at === shownPlayhead) return;

      const g = gesture.current;
      const offset = g?.kind === "move" && !(s.snapScale && s.key && g.dKey !== 0);
      const box = g?.kind === "box" ? { x0: g.from.x, y0: g.from.y, x1: g.to.x, y1: g.to.y } : null;
      r.draw(
        {
          view: v,
          dpr,
          ink: s.ink,
          beatTicks: Math.max(1, Math.round(TICKS_PER_WHOLE / s.sig.unit)),
          barTicks: barTicks(s.sig),
          endTick: loop,
          scaleMask: s.key ? scaleMask(s.key.root, s.key.scale) : 0,
          drag: g?.kind === "move" && offset ? [g.dTick, g.dKey] : [0, 0],
          resize: g?.kind === "resize" ? g.dLength : 0,
          minLength: g?.kind === "resize" ? g.minLength : 1,
          playhead: at,
          focusBounds: g ? null : focusBounds.current,
          box,
        },
        p,
      );
      if (STATS) {
        rollStats.draws++;
        rollStats.view = v;
        rollStats.scaleMask = s.key ? scaleMask(s.key.root, s.key.scale) : 0;
      }
      dirty.current = false;
      shownPlayhead = at;
      if ((v.topKey !== keys.top || v.keyPx !== keys.px) && strip.current) {
        keys = { top: v.topKey, px: v.keyPx };
        strip.current.style.setProperty("--key-px", `${v.keyPx}px`);
        strip.current.style.transform = `translateY(${(v.topKey - 128) * v.keyPx}px)`;
      }
    };
    drawFrame.current = schedule;
    const unsubscribeDpr = subscribePixelRatioChange((ratio) => {
      dpr = ratio;
      invalidate();
    });
    const unsubscribePlayback = latest ? subscribePlaybackStart(schedule) : undefined;
    if (latest?.current?.playing) schedule();
    return () => {
      drawFrame.current = null;
      unsubscribeDpr();
      unsubscribePlayback?.();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [invalidate, latest, refreshFocus, setRollView, songReader, store]);

  // Wheel: scroll; Shift scrolls time; Cmd/Ctrl (and a pinch) zooms time about the pointer.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      centreKey.current = null;
      const scale = e.deltaMode === 1 ? 16 : 1;
      const zoom = e.ctrlKey || e.metaKey;
      const dx = !zoom && e.shiftKey ? (e.deltaY || e.deltaX) : e.deltaX;
      const dy = !zoom && e.shiftKey ? 0 : e.deltaY;
      const next = wheelView(view.current, dx * scale, dy * scale, zoom ? e.clientX - el.getBoundingClientRect().left : undefined);
      setRollView(next.view, next.detached ? "wheel" : "editor");
      invalidate();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [invalidate, setRollView, use2d]);

  // Tool letters, while the typing keyboard is off.
  useEffect(() => {
    if (keyboard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || modalIsOpen() || isTypingTarget(e.target)) return;
      const t = TOOL_BUTTONS.find((x) => x.key === e.code);
      if (!t) return;
      e.preventDefault();
      setTool(t.tool);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keyboard]);

  const newId = () => --tempId.current;
  const context = (): ToolContext | null => {
    const s = scene.current;
    if (s.channel === null) return null;
    return {
      store,
      channel: s.channel,
      tool: s.tool,
      grid: s.grid,
      lastLength: lastLength.current,
      view: view.current,
      newId,
      scale: s.snapScale && s.key ? s.key : null,
      slide: s.slide,
      chord: s.chord,
    };
  };
  const pointer = (e: PointerEvent<HTMLCanvasElement>): Pointer => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const w = toWorld(view.current, x, y);
    return { x, y, tick: w.tick, key: w.key, button: e.button, shift: e.shiftKey };
  };
  const take = (step: Step) => {
    // A held stamp shows in the store only; the release sends it.
    const origin = gestureOrigin.current?.stamp ?? queue.stamp();
    if (!queue.accepts(origin)) return null;
    if (step.preview) store.apply(step.preview);
    if (step.edit) queue.commit(step.edit, origin);
    if (step.select) store.setSelection(step.select);
    if (step.lastLength !== undefined) lastLength.current = step.lastLength;
    invalidate();
    return step.gesture;
  };

  // Pointer edits and selection commands hand Delete to the selection until
  // an arrow key actively moves the Draw cursor again.
  const editSelection = () => {
    if (drawInput.current !== "cursor") return;
    drawInput.current = "dismissed";
    if (scene.current.tool === "draw") refreshFocus("never");
  };
  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    const ctx = context();
    // While a New, Open or Restore is on its way the old project shows, but takes no edits: a
    // gesture begun now would end in the project that replaces it.
    if (!ctx || gesture.current || isProjectReplacing()) return;
    e.preventDefault();
    if (!captureRollPointer(e.currentTarget, e.pointerId)) return;
    editSelection();
    const start = startGesture(ctx, pointer(e));
    // Only a press that replaces the selection needs a snapshot for Escape.
    gestureOrigin.current = {
      surface: e.currentTarget, pointerId: e.pointerId,
      stamp: queue.stamp(),
      selection: start.select && start.gesture.kind !== "none" ? store.selectedIds() : undefined,
    };
    gesture.current = take(start);
    refreshFocus("never");
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (gestureOrigin.current && gestureOrigin.current.pointerId !== e.pointerId) return;
    const ctx = context();
    if (!ctx) return;
    const p = pointer(e);
    pointerTick.current = p.tick;
    const held = gesture.current;
    if (held) {
      gesture.current = take(moveGesture(ctx, held, p));
      return;
    }
    e.currentTarget.style.cursor = cursorFor(ctx, p);
  };
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (gestureOrigin.current?.pointerId !== e.pointerId) return;
    const ctx = context();
    const held = gesture.current;
    gesture.current = null;
    if (ctx && held) {
      if (queue.accepts(gestureOrigin.current.stamp)) take(endGesture(ctx, held, pointer(e)));
      else queue.rejectHeld();
    }
    gestureOrigin.current = null;
    invalidate();
    // Keep the pointer's view even when erasing the cursor's note recovers it offscreen.
    refreshFocus("never");
  };
  const cancelGesture = useCallback(() => {
    const held = gesture.current;
    const selection = gestureOrigin.current?.selection;
    gesture.current = null; gestureOrigin.current = null;
    if (!held || held.kind === "none") return false;
    // A refetch replays a held stamp with its temporary ids. They still
    // belong to this preview even if the fetched revision has advanced.
    abandon(store, held);
    // An earlier edit can acquire permanent ids during the drag. The store
    // ignores any ids that disappeared in the meantime.
    if (selection) store.setSelection(selection.map(id => queue.resolveNoteId(id)));
    invalidate();
    refreshFocus("never");
    return true;
  }, [invalidate, queue, refreshFocus, store]);
  useEffect(() => registerRollCancellation(cancelGesture, gestureOrigin), [cancelGesture]);

  // What the toolbar buttons and the shortcuts do to the notes. Each works on the selected notes
  // of this channel; quantize, strum and humanize take all of its notes when none is selected.
  const worked = (): WireNote[] => {
    const ch = scene.current.channel;
    if (ch === null) return [];
    const picked = store.selectedNotes(ch);
    return picked.length ? picked : store.channelNotes(ch).map((id) => store.get(id)!);
  };
  const transform = (run: (notes: WireNote[]) => WireNote[]) => {
    const before = worked();
    const edit = changed(before, run(before));
    if (edit) queue.commit(edit);
  };
  const select = (ids: number[]) => {
    editSelection();
    store.setSelection(ids);
  };
  const add = (notes: WireNote[]) => {
    if (!notes.length) return;
    queue.commit({ add: notes, update: [], delete: [] });
    select(notes.map((n) => n.id));
  };
  const actions = {
    quantize: () => transform((ns) => quantize(ns, scene.current.grid)),
    strum: (direction: "up" | "down") => transform((ns) => strum(ns, amounts.values.spread, direction)),
    humanize: () => transform((ns) => humanize(ns, amounts.values.timing, amounts.values.velocity, humanizeSeed.current++)),
    selectAll: () => {
      const ch = scene.current.channel;
      if (ch !== null) select(store.channelNotes(ch));
    },
    copy: () => {
      const ch = scene.current.channel;
      const picked = ch === null ? [] : store.selectedNotes(ch);
      if (picked.length) clipboard = copy(picked);
    },
    paste: () => {
      const s = scene.current;
      if (!clipboard || s.channel === null) return;
      const at = snapTick(Math.max(0, pointerTick.current ?? view.current.scrollTick), s.grid, "floor");
      add(paste(clipboard, at, s.channel, newId, s.snapScale ? s.key : null));
    },
    duplicate: () => {
      const s = scene.current;
      const picked = s.channel === null ? [] : store.selectedNotes(s.channel);
      add(duplicate(picked, barTicks(s.sig)).map((n) => ({ ...n, id: newId() })));
    },
    remove: () => {
      const ids = store.selectedNotes(scene.current.channel ?? undefined).map((n) => n.id);
      if (ids.length) queue.commit({ add: [], update: [], delete: ids });
    },
    slide: (on: boolean) => {
      setSlide(on);
      const picked = store.selectedNotes(scene.current.channel ?? undefined);
      const edit = changed(picked, picked.map((n) => ({ ...n, slide: on })));
      if (edit) queue.commit(edit);
    },
  };
  const run = useRef(actions);
  useEffect(() => {
    run.current = actions;
  });

  const claimEdits = useCallback((pressed?: HTMLElement) => {
    ownsEdits.current = ownsNoteEdits(ownsEdits.current, "notes");
    if (!pressed) return;
    // Canvas gestures cancel native focus. An old Playlist canvas would
    // otherwise handle Delete before the window can route it to Notes.
    const active = document.activeElement;
    if (!active || pressed.contains(active) || !(inOtherEditor(active) || isTypingTarget(active))) return;
    pointerFocus.current = true;
    try { wrap.current?.focus({ preventScroll: true }); }
    finally { pointerFocus.current = false; }
  }, []);
  // The inline editor also owns its instrument strip, resize edge and Maximize.
  useImperativeHandle(rack?.claimEdits, () => claimEdits, [claimEdits]);

  // WebKit can leave the keyboard on the previous control after a click.
  useLayoutEffect(() => {
    // Sample focus before the workspace hands the keyboard to Notes on F7.
    const active = document.activeElement;
    ownsEdits.current = !active || !inOtherEditor(active);
    const rememberEditor = (event: Event) => {
      if (event.target instanceof Element) ownsEdits.current = ownsNoteEdits(ownsEdits.current, event.target);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (modalIsOpen()) return;
      if (!ownsEdits.current) {
        // While Notes is open, a declined Backspace on a ruler or button
        // must not navigate away from the editor in a WebKit history.
        if (e.key === "Backspace" && !e.isComposing && !isTypingTarget(e.target)) e.preventDefault();
        return;
      }
      const action = rollShortcutFor(e, navigator.platform);
      if (!action) return;
      e.preventDefault();
      run.current[action]();
    };
    window.addEventListener("pointerdown", rememberEditor, true);
    window.addEventListener("focusin", rememberEditor, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", rememberEditor, true);
      window.removeEventListener("focusin", rememberEditor, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const onDrawGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const horizontal = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    const vertical = e.key === "ArrowDown" ? -1 : e.key === "ArrowUp" ? 1 : 0;
    const move = !e.shiftKey && (horizontal !== 0 || vertical !== 0);
    let action: DrawAction | undefined;
    if (e.shiftKey && horizontal) action = horizontal < 0 ? "shorten" : "lengthen";
    else if (!e.shiftKey && e.key === "Enter") action = "enter";
    else if (!e.shiftKey && (e.key === "Delete" || e.key === "Backspace")) action = "remove";
    if (!move && !action) return;
    if (action === "remove" && drawInput.current !== "cursor") return;
    e.preventDefault();
    const ctx = context();
    const origin = queue.stamp();
    if (!ctx || ctx.channel !== channel || !queue.notesReady || origin.generation !== generation ||
      origin.patternId !== patternId || centred.current === undefined || !queue.accepts(origin)) return;
    if (move) {
      const cell = drawCell.current ?? startDrawCursor(view.current, ctx.grid);
      drawCell.current = moveDrawCursor(cell, ctx.grid, horizontal, vertical);
      drawInput.current = "cursor";
      showDrawFocus("always");
    } else if (action && drawInput.current === "cursor" && drawCell.current && !e.repeat) {
      const edit = drawCursorEdit(ctx, drawCell.current, action);
      if (edit) {
        take({ ...edit, gesture: { kind: "none" } });
        if (edit.cursor) drawCell.current = edit.cursor;
      }
      showDrawFocus("always");
    }
  };

  const onGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!ownsEdits.current || e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing ||
      e.altKey || e.ctrlKey || e.metaKey || gesture.current || modalIsOpen() || isProjectReplacing()) return;
    if (e.key === "Escape" && !e.shiftKey) {
      // Feel and Settings can still be open with focus outside their controls.
      if (document.querySelector(".roll-feel[open], [role='dialog']:not([data-device-window])")) return;
      const cursor = tool === "draw" && drawInput.current === "cursor";
      if (!cursor && store.selectedIds().length === 0) return;
      e.preventDefault();
      if (e.repeat) return;
      store.setSelection([]);
      if (cursor) {
        drawInput.current = "dismissed";
        showDrawFocus("never");
      }
      return;
    }
    if (tool === "draw") {
      onDrawGridKeyDown(e);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.repeat || !queue.notesReady) return;
      const focus = navigation.current();
      if (!focus) return;
      const id = focus.note.id;
      const selected = e.shiftKey ? new Set(store.selectedIds()) : new Set<number>();
      if (e.shiftKey && focus.selected) selected.delete(id);
      else selected.add(id);
      store.setSelection(selected);
      return;
    }
    if (e.shiftKey) return;
    const step = e.key === "ArrowLeft" ? "previous" : e.key === "ArrowRight" ? "next" :
      e.key === "Home" ? "first" : e.key === "End" ? "last" : null;
    if (!step) return;
    e.preventDefault();
    if (queue.notesReady) showFocus(navigation.move(step), "always");
  };

  const keyAt = useCallback((y: number) => Math.floor(view.current.topKey - y / view.current.keyPx), []);
  const reportKey = useCallback((m: string) => report.current(m), []);

  const tools = (
      <RollToolbar
        icons={!!rack}
        channelName={project?.channels.find(c => c.id === channel)?.name}
        noteSelection={() => ({ notes: worked(), selected: store.selectedNotes(channel ?? undefined).length,
          ready: queue.notesReady, keyboard, grid, duplicate: actions.duplicate })}
        onAlign={rack ? () => setDetached(false) : undefined}
        aligned={!detached}
        amounts={amounts}
        tool={tool}
        onTool={setTool}
        gridIndex={gridIndex}
        onGrid={setGridIndex}
        projectKey={projectKey}
        onKey={(key) => void apply({ kind: "setProjectKey", key })}
        snapScale={snapScale}
        onSnapScale={setSnapScale}
        slide={slide}
        onSlide={actions.slide}
        ghosts={ghosts}
        onGhosts={setGhosts}
        lane={lane}
        onLane={setLane}
        chord={chord}
        onChord={setChord}
        inversion={inversion}
        onInversion={setInversion}
        onQuantize={actions.quantize}
        onStrum={actions.strum}
        onHumanize={actions.humanize}
      />
  );
  return (
    <div className="roll" onPointerDownCapture={rack ? undefined : e => claimEdits(e.currentTarget)}
      onFocusCapture={rack ? undefined : () => claimEdits()}>
      {rack ? rack.toolbar && createPortal(tools, rack.toolbar) : tools}
      <div className="roll-body">
        <KeyColumn projectKey={project?.key ?? null} channel={channel} keyAt={keyAt} strip={strip} onError={reportKey} releaseKeys={releaseKeys} />
        <div className="roll-wrap" ref={wrap} tabIndex={0} role="group" aria-label="Piano roll note grid"
          aria-describedby={keyboardHelp} onKeyDown={onGridKeyDown}
          onFocus={() => {
            if (pointerFocus.current) { drawInput.current = "dismissed"; return; }
            if (!gesture.current) drawInput.current = opening.current ? "dismissed" : "cursor";
            refreshFocus("always");
          }}
          onBlur={() => {
            drawInput.current = "dismissed";
            if (focusBounds.current) invalidate();
            focusBounds.current = null;
            focusedNote.current = null;
            setAnnouncement("");
          }}>
          <span id={keyboardHelp} className="visually-hidden">
            {tool === "draw"
              ? "Draw. Use Left and Right to move by snap and Up and Down to change pitch. Enter adds or selects a note. Delete removes it. Shift with Left or Right changes its length. Escape hides the cursor. An arrow key brings it back. Switch to Select to move between existing notes."
              : "Use Left and Right to move between notes, Home and End to jump. Enter selects one note, Shift+Enter toggles selection, and Escape clears it."}
          </span>
          <span className="visually-hidden" role="status" aria-label="Focused piano roll note" aria-live="polite" aria-atomic="true">
            {announcement}
          </span>
          <canvas
            key={use2d ? "2d" : "webgl2"}
            ref={canvas}
            className="roll-canvas"
            aria-label="Piano roll notes"
            data-hint={EMPTY_HINT}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onContextMenu={(e) => e.preventDefault()}
          />
          {empty && channel !== null && <p className="roll-empty">{EMPTY_HINT}</p>}
        </div>
      </div>
      {lane && <VelocityLane store={store} queue={queue} channel={channel} view={view} viewChangedRef={laneViewChangedRef} ink={ink} />}
    </div>
  );
}

/** A gesture that ends without a release takes back the notes it only showed. */
function abandon(store: NoteStore, g: Gesture | null) {
  const held = heldNotes(g);
  if (held.length) store.apply({ add: [], update: [], delete: held.map((n) => n.id) });
}

/** The pointer's look over the roll: a resize arrow on a note's right edge, a hand on a note. */
function cursorFor(ctx: ToolContext, p: Pointer): string {
  if (ctx.tool === "delete" || ctx.tool === "slice") return "crosshair";
  const hit = ctx.store.hitTest(p.tick, Math.floor(p.key), ctx.channel);
  if (hit === null) return ctx.tool === "select" ? "default" : "copy";
  const n = ctx.store.get(hit)!;
  const edge = (n.tick + n.length - ctx.view.scrollTick) * ctx.view.tickPx - p.x;
  return edge <= Math.min(EDGE_PX, (n.length * ctx.view.tickPx) / 2) ? "ew-resize" : "grab";
}
