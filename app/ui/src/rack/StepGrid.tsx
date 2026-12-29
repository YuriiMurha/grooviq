import { createDropLayout, registerStepDrop } from "../browser/soundDropTargets";
import { modalIsOpen } from "../project/shortcuts";
import { useKeyAdjustment } from "../project/keyAdjustment";
import { registerGestureCancellation } from "../project/pending";
import { historyDragActive } from "../project/noteHistory";
import { isProjectReplacing } from "../project/replacement";
import type { PatternStamp } from "../api/patterns";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import type { PlayMode } from "../api/generated/contract";
import type { WireNote } from "../api/notes";
import type { ChannelView, Edit, PatternView } from "../api/project";
import type { LiveFrame } from "../live/decode";
import { useProject } from "../project/context";
import type { SongReader } from "../transport/songPlayhead";
import { heardTicks } from "../transport/position";
import {
  GRID_HINT,
  backingScale,
  buildInstances,
  cellAt,
  nextFocus,
  rollHint,
  stepHint,
  velocityFromDrag,
  type Cell,
  type GridLayout,
} from "./gridModel";
import { readPalette, type GridRenderer, type Palette } from "./palette";
import { subscribePixelRatioChange, subscribePlaybackStart, subscribeThemeChange } from "../ui/signals";
import { createCanvasRenderer } from "./canvasRenderer";
import { createGlRenderer } from "./glRenderer";
import { createGridWake } from "./gridWake";
import { TICKS_PER_STEP, hitOnset, silentRows, type PlayedRows } from "./playheadColumn";
import { EDGE, pageForStep, type RackLayout } from "./rackLayout";
import { rollInstances } from "./rollPreview";

/** Pixels a press must move before it counts as a velocity drag. */
const DRAG_START_PX = 3;
/** What Alt+Up and Alt+Down change the velocity by. */
const VELOCITY_KEY_STEP = 0.1;
const NO_NOTES: WireNote[] = [];

/** How long a lost WebGL context may stay lost before the grid gives up on it and draws in 2D. */
export const RESTORE_WAIT_MS = 2000;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

let warnedPalette = false;
function paletteOf(root: Element): Palette {
  const palette = readPalette(root);
  if (palette.missing.length > 0 && !warnedPalette) {
    warnedPalette = true;
    console.warn(`The step grid is missing theme tokens: ${palette.missing.join(", ")}.`);
  }
  return palette;
}

interface Props {
  layout: RackLayout;
  scroller?: RefObject<HTMLDivElement | null>;
  channels: ChannelView[];
  pattern: PatternView;
  bpm: number;
  /** The live stream's latest frame, read once per animation frame for the playhead. */
  latest: RefObject<LiveFrame | null>;
  /** The output's rate, for the latency shift of the playhead. */
  sampleRate: number;
  songReader?: SongReader;
  /** A failed Open or a pending load can leave the mode unknown. */
  playMode: PlayMode | null;
  /** The pattern's notes: roll channels (`ChannelView.roll`) show them instead of steps. */
  notes?: WireNote[];
  /** A roll channel's row was clicked (or Enter pressed on it): open the piano roll there. */
  onOpenRoll?: (channel: number) => void;
  /** Makes the WebGL2 renderer for the canvas; `null` when WebGL2 or its shaders are not
   * available (tests pass a recording one). */
  createRenderer?: (canvas: HTMLCanvasElement) => GridRenderer | null;
  /** Makes the 2D renderer used instead, always on a fresh canvas: one that has handed out a
   * WebGL2 context cannot give a 2D one. */
  createFallbackRenderer?: (canvas: HTMLCanvasElement) => GridRenderer;
}

/** A velocity being previewed, or committed and waiting for the view that holds it. */
interface Override {
  row: number;
  step: number;
  velocity: number;
}

interface KeyVelocity extends Override {
  channel: number;
  origin: PatternStamp;
}

interface Press {
  origin: PatternStamp;
  cell: Cell;
  y: number;
  start: number;
  lit: boolean;
  moved: boolean;
}

/** What the draw loop reads; React keeps it current without restarting the loop. */
interface Scene extends PlayedRows {
  keyOverride: Override | null;
  inks: number[];
  layout: GridLayout;
  focus: Cell | null;
  bpm: number;
  sampleRate: number;
}

/** The channel rack's step grid: one canvas for every channel's steps. The cells, playhead and
 * focus are drawn by a `GridRenderer`; React only handles input and sizing. */
export function StepGrid({
  layout: bounds,
  scroller,
  channels,
  pattern,
  bpm,
  latest,
  sampleRate,
  playMode,
  songReader,
  notes = NO_NOTES,
  onOpenRoll = () => {},
  createRenderer = createGlRenderer,
  createFallbackRenderer = createCanvasRenderer,
}: Props) {
  const { apply, view: projectView } = useProject();
  const originNow = useRef<PatternStamp>({ generation: 0, patternId: 0, revision: 1 });
  useEffect(() => { originNow.current = { generation: projectView?.generation ?? 0, patternId: pattern.id, revision: projectView?.notesRevision ?? 1 }; }, [projectView?.generation, projectView?.notesRevision, pattern.id]);
  const stamp = (): PatternStamp => originNow.current;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [focus, setFocus] = useState<Cell>({ row: 0, step: 0 });
  const [hasFocus, setHasFocus] = useState(false);
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  // Set by keyboard moves: the focused cell is scrolled into view (long patterns, many rows).
  const reveal = useRef(false);
  const anchor = useRef<HTMLSpanElement>(null);
  // The canvas had focus when WebGL2 was given up: the new 2D canvas takes it.
  const refocus = useRef(false);

  const rows = channels.length;
  const steps = pattern.steps;
  const cells = channels.map((c) => pattern.cells[c.id] ?? []);
  const focusCell = nextFocus(focus, "", rows, steps);
  const cssWidth = bounds.width + 2 * EDGE;
  const cssHeight = bounds.height + 2 * EDGE;
  const scale = backingScale(cssWidth, cssHeight, dpr);
  const layout = useMemo<GridLayout>(() => ({ ...bounds, dpr: scale }), [bounds, scale]);

  const scene = useRef<Scene | null>(null);
  const wake = useRef<ReturnType<typeof createGridWake> | null>(null);
  const markDirty = useCallback(() => wake.current?.markDirty(), []);

  useEffect(() => subscribePixelRatioChange(setDpr), []);
  const override = useRef<Override | null>(null);
  const keys = useKeyAdjustment();
  const [preview, setPreview] = useState<KeyVelocity | null>(null);
  const [submitted, setSubmitted] = useState<KeyVelocity | null>(null);
  const keyValue = preview ?? submitted;
  const focusedChannel = channels[focusCell.row];
  const shown = keyValue && keyValue.channel === focusedChannel?.id && !focusedChannel.roll &&
    keyValue.row === focusCell.row && keyValue.step === focusCell.step && keyValue.origin.patternId === pattern.id &&
    keyValue.origin.generation === projectView?.generation ? keyValue : null;
  // Set once a velocity edit is applied: the next view holds the value, so the override goes.
  const settled = useRef(false);
  const press = useRef<Press | null>(null);

  const renderer = useRef<GridRenderer | null>(null);
  const palette = useRef<Palette | null>(null);
  const factories = useRef({ gl: createRenderer, fallback: createFallbackRenderer });
  // Once WebGL2 has failed (no renderer, or a context lost for good) the grid draws in 2D on a
  // new canvas element (the `key` below), and stays there.
  const [use2d, setUse2d] = useState(false);

  useEffect(() => {
    factories.current = { gl: createRenderer, fallback: createFallbackRenderer };
  }, [createRenderer, createFallbackRenderer]);

  // Keep the scene current; any change is a redraw. A new view comes with new `channels` and
  // `pattern` objects.
  const focusRow = hasFocus ? focusCell.row : -1;
  const focusStep = hasFocus ? focusCell.step : -1;
  useEffect(() => {
    if (settled.current) {
      override.current = null;
      settled.current = false;
    }
    scene.current = {
      keyOverride: shown,
      cells: channels.map((c) => pattern.cells[c.id] ?? []),
      roll: channels.map((c, i) => (c.roll ? rollInstances(layout, i, notes, c.id, c.color, focusRow === i) : null)),
      silent: silentRows(channels),
      swing: pattern.swing,
      playMode,
      inks: channels.map((c) => c.color),
      layout,
      focus: focusRow >= 0 ? { row: focusRow, step: focusStep } : null,
      bpm,
      sampleRate,
    };
    markDirty();
  }, [channels, pattern, notes, layout, focusRow, focusStep, bpm, sampleRate, playMode, shown, markDirty]);

  useEffect(() => {
    if (!reveal.current || !hasFocus) return;
    reveal.current = false;
    anchor.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [focusRow, focusStep, hasFocus]);

  // The renderer: WebGL2 first, rebuilt when a lost context comes back. If WebGL2 gives no
  // renderer, or a lost context is not back within RESTORE_WAIT_MS, switch to 2D for good.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let wait: ReturnType<typeof setTimeout> | undefined;
    const giveUp = () => {
      refocus.current = document.activeElement === el;
      setHasFocus(false);
      setUse2d(true);
    };
    const refreshPalette = () => {
      palette.current = paletteOf(document.documentElement);
      markDirty();
    };
    const build = () => {
      clearTimeout(wait);
      refreshPalette();
      const made = use2d ? factories.current.fallback(el) : factories.current.gl(el);
      renderer.current = made;
      if (use2d && refocus.current) {
        refocus.current = false;
        el.focus();
      }
      // Deferred: a state change straight from an effect would render in a cascade.
      if (!made) queueMicrotask(giveUp);
    };
    const onLost = (e: Event) => {
      e.preventDefault();
      renderer.current = null;
      clearTimeout(wait);
      wait = setTimeout(giveUp, RESTORE_WAIT_MS);
    };
    build();
    const unsubscribeTheme = subscribeThemeChange(refreshPalette);
    if (!use2d) {
      el.addEventListener("webglcontextlost", onLost);
      el.addEventListener("webglcontextrestored", build);
    }
    return () => {
      unsubscribeTheme();
      clearTimeout(wait);
      el.removeEventListener("webglcontextlost", onLost);
      el.removeEventListener("webglcontextrestored", build);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [use2d, markDirty]);

  useEffect(() => {
    // Read every frame, so a change of the setting shows at once. (jsdom has no matchMedia.)
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let earliest = 0;
    const playhead = {
      read: () => {
        const frame = latest.current;
        const s = scene.current;
        if (!frame?.playing || !s || s.layout.steps.length === 0) return null;
        if (s.playMode === "song") {
          const position = songReader?.read(frame, s.bpm, s.sampleRate);
          if (!position) return undefined;
          earliest = position.tick % TICKS_PER_STEP - position.elapsed;
          return position.tick;
        }
        earliest = 0;
        const ticks = Number(heardTicks(frame.positionTicks, frame.outputLatencyFrames, s.bpm, s.sampleRate));
        // Not wrapped before the start: a loop shorter than the latency would come round to it early.
        return ticks < 0 ? ticks : ticks % (s.layout.steps.length * TICKS_PER_STEP);
      },
      onset: (step: number) => scene.current && hitOnset(scene.current, step, earliest),
      still: () => motion?.matches ?? false,
      follow: (step: number) => {
        const layout = scene.current?.layout;
        if (!element || !layout?.steps[step]) return true;
        // The linked roll and velocity lane use this same time axis.
        if (press.current || historyDragActive()) return false;
        const page = pageForStep(layout, step, left);
        if (page === left) following = true;
        else if (following) {
          left = page;
          element.scrollLeft = page;
        }
        return true;
      },
    };
    // Scroll events keep the position current without a layout read in the playhead loop.
    const element = scroller?.current;
    let left = element?.scrollLeft ?? 0;
    let following = true;
    const scrolled = () => {
      const actual = element?.scrollLeft ?? 0;
      // Our page turn records its destination before the scroll event arrives.
      // A wheel, scrollbar or keyboard reveal chooses a different destination.
      if (Math.abs(actual - left) > 0.5) following = false;
      left = actual;
    };
    element?.addEventListener("scroll", scrolled);
    let instances: Float32Array = new Float32Array(0);
    const draw = (step: number | null, flash: number, changed: boolean) => {
      const s = scene.current;
      const r = renderer.current;
      const p = palette.current;
      if (!s || !r || !p) return false;
      if (changed) {
        const drag = override.current;
        const key = s.keyOverride;
        const shownCells = drag || key
          ? s.cells.map((row, i) => {
              if (i !== drag?.row && i !== key?.row) return row;
              const copy = row.slice();
              if (drag?.row === i) copy[drag.step] = drag.velocity;
              if (key?.row === i) copy[key.step] = key.velocity;
              return copy;
            })
          : s.cells;
        instances = buildInstances(s.layout, shownCells, s.inks, s.focus, s.roll, s.silent);
      }
      if (step !== null && !s.layout.steps[step]) step = null;
      r.draw(instances, s.layout, p, step, flash);
      return true;
    };
    const scheduler = createGridWake(playhead, draw);
    wake.current = scheduler;
    const unsubscribe = subscribePlaybackStart(() => {
      following = true;
      scheduler.startPlayback();
    });
    scheduler.markDirty();
    return () => {
      unsubscribe();
      wake.current = null;
      element?.removeEventListener("scroll", scrolled);
      scheduler.cancel();
    };
  }, [latest, songReader, scroller]);

  const valueAt = (cell: Cell): number | null => cells[cell.row]?.[cell.step] ?? null;
  const channelAt = (cell: Cell) => channels[cell.row];

  const send = useCallback((edit: Edit, origin?: PatternStamp) => apply(edit, undefined, origin), [apply]);

  const cellFrom = (e: { clientX: number; clientY: number }, rect = canvas.current?.getBoundingClientRect()) =>
    rect ? cellAt(layout, e.clientX - rect.left - EDGE, e.clientY - rect.top - EDGE) : null;

  const [dropLayout] = useState(createDropLayout);
  useLayoutEffect(() => registerStepDrop(({ x, y }) => {
    const el = canvas.current;
    if (!el || !projectView || isProjectReplacing() || modalIsOpen() ||
        !Number.isFinite(x) || !Number.isFinite(y) || document.elementFromPoint(x, y) !== el) return null;
    const rect = el.getBoundingClientRect();
    const version = dropLayout(el, rect.left, rect.top, rect.width, rect.height, layout.width, layout.height,
      rows, steps, layout.gap, layout.rows[0]?.height, layout.rows.at(-1)?.height,
      layout.open?.row, layout.open?.top, layout.open?.height);
    const cell = cellFrom({ clientX: x, clientY: y }, rect);
    if (!cell || channels[cell.row]?.roll) return { layout: version, destination: { kind: "append" } };
    const channel = channelAt(cell).id;
    const empty = valueAt(cell) === null ? { channel,
      add: () => void send({ kind: "toggleStep", channel, step: cell.step }, stamp()) } : undefined;
    return { layout: version, empty, destination: { kind: "hit", step: cell.step,
      pattern: { generation: projectView.generation, patternId: pattern.id, revision: projectView.notesRevision } } };
  }));

  const setHint = (text: string) => canvas.current?.setAttribute("data-hint", text);

  const hintFor = (cell: Cell | null) => {
    const ch = cell && channelAt(cell);
    if (!cell || !ch) return GRID_HINT;
    return ch.roll ? rollHint(ch.name) : stepHint(ch.name, cell.step);
  };

  const moveFocus = (cell: Cell) => {
    reveal.current = true;
    setFocus(cell);
    setHint(hintFor(cell));
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (isProjectReplacing()) return;
    if (e.button !== 0) return;
    const cell = cellFrom(e);
    if (!cell) return;
    keys.finish();
    setFocus(cell);
    // A roll channel's preview opens the piano roll on release; it never edits a step.
    const value = channelAt(cell)?.roll ? null :
      shown?.row === cell.row && shown.step === cell.step ? shown.velocity : valueAt(cell);
    press.current = { origin: stamp(), cell, y: e.clientY, start: value ?? 0, lit: value !== null, moved: false };
    markDirty();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no pointer capture here */
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const p = press.current;
    if (!p) {
      setHint(hintFor(cellFrom(e)));
      return;
    }
    if (!p.lit) return;
    const dy = e.clientY - p.y;
    if (!p.moved && Math.abs(dy) < DRAG_START_PX) return;
    p.moved = true;
    settled.current = false;
    override.current = { ...p.cell, velocity: velocityFromDrag(p.start, dy) };
    markDirty();
  };

  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const p = press.current;
    press.current = null;
    if (!p || e.button !== 0) return;
    markDirty();
    const ch = channelAt(p.cell);
    if (!ch) return;
    if (ch.roll) {
      if (cellFrom(e)?.row === p.cell.row) onOpenRoll(ch.id);
      return;
    }
    if (p.moved && override.current) {
      // One edit for the whole drag; the drawn value stays until the view holds it.
      const velocity = round2(override.current.velocity);
      override.current = { ...p.cell, velocity };
      const { row, step } = p.cell;
      void send({ kind: "setStepVelocity", channel: ch.id, step, velocity }, p.origin).then((applied) => {
        if (stamp().patternId !== p.origin.patternId || stamp().generation !== p.origin.generation) return;
        if (override.current?.row !== row || override.current.step !== step) return;
        if (!applied || scene.current?.cells[row]?.[step] === velocity) {
          // Refused (the view is unchanged), or the new view is already in the scene.
          override.current = null;
          markDirty();
        } else {
          settled.current = true;
        }
      });
    } else if (!p.moved) {
      void send({ kind: "toggleStep", channel: ch.id, step: p.cell.step }, p.origin);
    }
  };

  useEffect(() => registerGestureCancellation(() => {
    if (!press.current && !override.current) return;
    press.current = null; override.current = null; markDirty();
  }), [markDirty]);

  useLayoutEffect(() => {
    keys.cancel();
  }, [keys, pattern.id, projectView?.generation, focusedChannel?.id, focusedChannel?.roll, focusCell.step]);

  useEffect(() => {
    press.current = null; override.current = null; markDirty();
  }, [pattern.id, projectView?.generation, markDirty]);

  const onPointerCancel = () => {
    press.current = null;
    override.current = null;
    markDirty();
  };

  const onContextMenu = (e: MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const cell = cellFrom(e);
    if (!cell) return;
    keys.finish();
    const ch = channelAt(cell);
    if (ch && !ch.roll && valueAt(cell) !== null) void send({ kind: "clearStep", channel: ch.id, step: cell.step });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (rows === 0 || steps === 0) return;
    const ch = channelAt(focusCell);
    // A roll channel's row has no steps: Enter opens the piano roll, step keys do nothing.
    const roll = ch?.roll ?? false;
    const value = roll ? null : valueAt(focusCell);
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (!ch || value === null || press.current || isProjectReplacing()) return;
      const drag = override.current;
      const base = drag?.row === focusCell.row && drag.step === focusCell.step ? drag.velocity : value;
      const current = keys.current(e.key, shown?.velocity ?? base);
      const velocity = round2(clamp01(current + (e.key === "ArrowUp" ? VELOCITY_KEY_STEP : -VELOCITY_KEY_STEP)));
      // A repeat at the limit still arms the pause for an unfinished change.
      if (velocity === current && !(e.repeat && preview)) return;
      keys.input(e.key, e.repeat, velocity, () => {
        const origin = stamp();
        const target = { ...focusCell, channel: ch.id, origin };
        return {
          alive: () => stamp().generation === origin.generation && stamp().patternId === origin.patternId,
          input: (v) => {
            setPreview(previous => previous?.velocity === v ? previous : { ...target, velocity: v });
            return true;
          },
          cancel: () => setPreview(null),
          commit: (v) => {
            const request = { ...target, velocity: v };
            setPreview(null);
            setSubmitted(request);
            // A slow reply must not clear a newer press on the same step.
            void send({ kind: "setStepVelocity", channel: ch.id, step: target.step, velocity: v }, origin)
              .finally(() => setSubmitted(pending => pending === request ? null : pending));
          },
        };
      });
      return;
    }
    switch (e.key) {
      case "ArrowUp":
      case "ArrowDown":
      case "ArrowLeft":
      case "ArrowRight":
      case "Home":
      case "End":
        e.preventDefault();
        keys.finish();
        moveFocus(nextFocus(focusCell, e.key, rows, steps));
        return;
      case "Enter":
        e.preventDefault();
        // A held Enter repeats: one toggle per press.
        if (e.repeat || !ch) return;
        keys.finish();
        if (roll) onOpenRoll(ch.id);
        else void send({ kind: "toggleStep", channel: ch.id, step: focusCell.step });
        return;
      case "Delete":
      case "Backspace":
        e.preventDefault();
        keys.finish();
        if (ch && value !== null) void send({ kind: "clearStep", channel: ch.id, step: focusCell.step });
        return;
      default:
        return;
    }
  };

  const focusedValue = shown?.velocity ?? valueAt(focusCell);
  const status = !hasFocus || !focusedChannel
    ? ""
    : focusedChannel.roll
      ? `${focusedChannel.name}, piano-roll notes`
      : `${focusedChannel.name}, step ${focusCell.step + 1}, ${
          focusedValue === null ? "off" : `on, velocity ${Math.round(focusedValue * 100)}%`
        }`;

  return (
    <div className="step-grid">
      <canvas
        key={use2d ? "2d" : "webgl2"}
        ref={canvas}
        className="step-grid-canvas"
        tabIndex={0}
        aria-label="Step grid"
        aria-describedby="step-grid-keys"
        data-hint={GRID_HINT}
        width={Math.round(cssWidth * scale)}
        height={Math.round(cssHeight * scale)}
        style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={() => {
          if (!press.current) setHint(GRID_HINT);
        }}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        onFocus={() => setHasFocus(true)}
        onBlur={() => { keys.finish(); setHasFocus(false); }}
      />
      <span
        ref={anchor}
        className="step-grid-anchor"
        aria-hidden
        style={{
          left: EDGE + (bounds.steps[focusCell.step]?.left ?? 0),
          top: EDGE + (bounds.cells[focusCell.row]?.top ?? 0),
          width: bounds.steps[focusCell.step]?.width ?? 0,
          height: bounds.cells[focusCell.row]?.height ?? 0,
        }}
      />
      <span id="step-grid-keys" className="visually-hidden">
        Arrow keys move between steps. Enter adds or removes a hit, Delete clears it, Alt with Up or
        Down changes its velocity.
      </span>
      <span className="visually-hidden" aria-live="polite" data-testid="step-grid-status">
        {status}
      </span>
    </div>
  );
}
