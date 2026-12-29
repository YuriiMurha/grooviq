import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channel, createFakeEngine, project, type FakeEngine } from "../test/fakeEngine";

const engine = vi.hoisted(() => ({ current: null as FakeEngine | null }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => engine.current!.invoke(cmd, args),
}));

import type { ProjectView } from "../api/project";
import { HintBar } from "../hint/HintBar";
import type { LiveFrame } from "../live/decode";
import { Session } from "../test/Session";
import { publishPlaybackStart } from "../ui/signals";
import { FLAG_FOCUS, FLAG_SILENT, STRIDE, type GridLayout } from "./gridModel";
import type { GridRenderer, Palette } from "./palette";
import { StepGrid } from "./StepGrid";

import { EDGE, rackLayout } from "./rackLayout";
const PITCH = 34, GAP = 5, CELL = PITCH - GAP;
const LEFT = 10;
const TOP = 20;

/** Where the middle of a cell is, in client pixels. */
const at = (row: number, step: number) => ({
  clientX: LEFT + EDGE + step * PITCH + CELL / 2,
  clientY: TOP + EDGE + row * 40 + 20,
});

interface Draw {
  instances: Float32Array;
  /** The array the renderer was given: the same one again means the cells were not rebuilt. */
  source: Float32Array;
  layout: GridLayout;
  playhead: number | null;
  flash: number;
}

/** A renderer that only remembers what it was asked to draw. */
function recorder() {
  const draws: Draw[] = [];
  const renderers: (GridRenderer & { dispose: ReturnType<typeof vi.fn> })[] = [];
  const factory = vi.fn<(canvas: HTMLCanvasElement) => GridRenderer>(() => {
    const r = {
      draw: (source: Float32Array, layout: GridLayout, _palette: Palette, playhead: number | null, flash: number) => {
        draws.push({ instances: source.slice(), source, layout, playhead, flash });
      },
      dispose: vi.fn(),
    };
    renderers.push(r);
    return r;
  });
  return { draws, renderers, factory };
}

/** The velocity a draw shows for a cell (-1 when empty), and its flags. */
const velocityIn = (d: Draw, row: number, step: number) =>
  d.instances[(row * d.layout.steps.length + step) * STRIDE + 5];
const flagsIn = (d: Draw, row: number, step: number) =>
  d.instances[(row * d.layout.steps.length + step) * STRIDE + 6];

// Animation frames run only when a test asks.
let frames: FrameRequestCallback[] = [];
const nextFrame = () =>
  act(() => {
    const run = frames;
    frames = [];
    for (const cb of run) cb(performance.now());
  });

const KICK = channel(1, "Kick");
const SNARE = channel(2, "Snare");

function setup(
  view: ProjectView,
  opts: {
    latest?: RefObject<LiveFrame | null>;
    renderer?: boolean;
    /** The WebGL2 factory fails (no context, or shaders that do not link). */
    glFails?: boolean;
  } = {},
) {
  engine.current = createFakeEngine(view);
  const rec = recorder();
  const fallback = recorder();
  const failingGl = vi.fn<(canvas: HTMLCanvasElement) => GridRenderer | null>(() => null);
  const latest = opts.latest ?? createRef<LiveFrame | null>();
  const errors: string[] = [];
  const tree = (playMode: "pattern" | "song") => (
    <>
      <Session onError={(m) => errors.push(m)}>
        {(v) => (
          <StepGrid
            layout={rackLayout({ rowCount: v.channels.length, steps: v.pattern.steps, rowSize: "full",
              openRow: null, openHeight: 0, compact: false, availableWidth: v.pattern.steps * PITCH - GAP })}
            channels={v.channels}
            pattern={v.pattern}
            bpm={v.bpm}
            latest={latest}
            sampleRate={48000}
            playMode={playMode}
            createRenderer={opts.renderer === false ? undefined : opts.glFails ? failingGl : rec.factory}
            createFallbackRenderer={opts.renderer === false ? undefined : fallback.factory}
          />
        )}
      </Session>
      <HintBar />
    </>
  );
  const { unmount, rerender } = render(tree("pattern"));
  const setPlayMode = (mode: "pattern" | "song") => rerender(tree(mode));
  return { rec, fallback, failingGl, latest, errors, unmount, setPlayMode, engine: engine.current, startPlayback: publishPlaybackStart };
}

/** The live stream's frame at a position; the output latency is in frames at 48 kHz. */
const frame = (ticks: number, playing = true, latency = 0): LiveFrame => ({
  peak: [0, 0],
  playing,
  tone: false,
  frames: 0n,
  faults: 0,
  guardHits: 0,
  outputLatencyFrames: latency,
  positionTicks: BigInt(ticks),
  appliedSeekId: 0n,
});

/** The grid at rest, with the live stream in the test's hands. */
async function setupPlayback(view: ProjectView) {
  const latest = createRef<LiveFrame | null>() as { current: LiveFrame | null };
  const made = setup(view, { latest });
  await grid();
  nextFrame();
  /** One animation frame with the live stream at `live`: how many draws it made. */
  const drawsAt = (live: LiveFrame) => {
    const starts = live.playing && !latest.current?.playing;
    latest.current = live;
    if (starts) made.startPlayback();
    const before = made.rec.draws.length;
    nextFrame();
    return made.rec.draws.length - before;
  };
  return { ...made, drawsAt };
}

/** The grid once it is on screen and its effects (renderer, a 2D swap) have run: the first view
 * arrives outside `act`, so React may show the canvas before it flushes them. */
async function grid() {
  await screen.findByLabelText("Step grid");
  await act(async () => {});
  return screen.getByLabelText("Step grid");
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: LEFT,
    top: TOP,
    x: LEFT,
    y: TOP,
    width: 16 * PITCH - GAP,
    height: 2 * 40,
    right: LEFT + 16 * PITCH - GAP,
    bottom: TOP + 2 * 40,
    toJSON: () => ({}),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("StepGrid", () => {
  it("click_toggles_a_step", async () => {
    const { engine } = setup(project([KICK, SNARE]));
    const canvas = await grid();
    fireEvent.pointerDown(canvas, { ...at(1, 4), button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { ...at(1, 4), button: 0, pointerId: 1 });
    await waitFor(() => expect(engine.edits()).toEqual([{ kind: "toggleStep", channel: 2, step: 4 }]));
    // A click in a gap does nothing.
    const gap = { clientX: LEFT + EDGE + CELL + 1, clientY: TOP + EDGE + 5, button: 0, pointerId: 1 };
    fireEvent.pointerDown(canvas, gap);
    fireEvent.pointerUp(canvas, gap);
    await act(async () => {});
    expect(engine.edits()).toHaveLength(1);
  });

  it("the canvas is sized by its cells and the device pixel ratio", async () => {
    vi.stubGlobal("devicePixelRatio", 2);
    setup(project([KICK, SNARE]));
    const canvas = (await grid()) as HTMLCanvasElement;
    // The grid, and an edge around it for the rings and the shadow.
    const width = 16 * PITCH - GAP + 2 * EDGE;
    const height = 2 * 40 + 2 * EDGE;
    expect(canvas.style.width).toBe(`${width}px`);
    expect(canvas.style.height).toBe(`${height}px`);
    expect(canvas.width).toBe(width * 2);
    expect(canvas.height).toBe(height * 2);
    expect(canvas.tabIndex).toBe(0);
  });

  it("right_click_clears_a_step", async () => {
    const { engine } = setup(project([KICK], { 1: [0.8] }));
    const canvas = await grid();
    // The right button's press and release do not toggle; its context menu clears.
    fireEvent.pointerDown(canvas, { ...at(0, 0), button: 2, pointerId: 1 });
    fireEvent.pointerUp(canvas, { ...at(0, 0), button: 2, pointerId: 1 });
    const menu = fireEvent.contextMenu(canvas, { ...at(0, 0), button: 2 });
    expect(menu).toBe(false); // the browser's menu is prevented
    await waitFor(() => expect(engine.edits()).toEqual([{ kind: "clearStep", channel: 1, step: 0 }]));
    // An empty step has nothing to clear.
    fireEvent.contextMenu(canvas, { ...at(0, 1), button: 2 });
    await act(async () => {});
    expect(engine.edits()).toHaveLength(1);
  });

  it("dragging_a_lit_step_up_raises_its_velocity_and_commits_once_on_release", async () => {
    const { engine, rec } = setup(project([KICK], { 1: [null, null, 0.5] }));
    const canvas = await grid();
    nextFrame();
    const start = at(0, 2);
    fireEvent.pointerDown(canvas, { ...start, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: start.clientX, clientY: start.clientY - 25, pointerId: 1, buttons: 1 });
    nextFrame();
    expect(velocityIn(rec.draws.at(-1)!, 0, 2)).toBeCloseTo(0.75);
    // Moving off the cell keeps dragging the same step.
    fireEvent.pointerMove(canvas, { clientX: start.clientX + 80, clientY: start.clientY - 40, pointerId: 1, buttons: 1 });
    nextFrame();
    expect(velocityIn(rec.draws.at(-1)!, 0, 2)).toBeCloseTo(0.9);
    expect(engine.edits()).toEqual([]);

    fireEvent.pointerUp(canvas, { clientX: start.clientX + 80, clientY: start.clientY - 40, pointerId: 1 });
    await waitFor(() => expect(engine.edits()).toHaveLength(1));
    const [edit] = engine.edits();
    expect(edit).toMatchObject({ kind: "setStepVelocity", channel: 1, step: 2 });
    expect((edit as { velocity: number }).velocity).toBeCloseTo(0.9);
    // Still one edit once things settle; the drawn value stays.
    await act(async () => {});
    nextFrame();
    expect(engine.edits()).toHaveLength(1);
    expect(velocityIn(rec.draws.at(-1)!, 0, 2)).toBeCloseTo(0.9);
  });

  it("dragging an empty step does nothing until release, which adds it", async () => {
    const { engine } = setup(project([KICK]));
    const canvas = await grid();
    fireEvent.pointerDown(canvas, { ...at(0, 3), button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { ...at(0, 3), clientY: at(0, 3).clientY - 30, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(canvas, { ...at(0, 3), pointerId: 1 });
    await waitFor(() => expect(engine.edits()).toEqual([{ kind: "toggleStep", channel: 1, step: 3 }]));
  });

  it("enter_toggles_the_focused_step_and_delete_clears_it", async () => {
    const { engine } = setup(project([KICK, SNARE]));
    const canvas = await grid();
    act(() => canvas.focus());
    fireEvent.keyDown(canvas, { key: "ArrowDown" });
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    fireEvent.keyDown(canvas, { key: "Enter" });
    await waitFor(() => expect(engine.edits()).toEqual([{ kind: "toggleStep", channel: 2, step: 2 }]));
    // Lit now (velocity 0.8): Alt+Up raises it by 0.1, Alt+Down lowers it.
    await waitFor(() => expect(engine.view.pattern.cells["2"][2]).toBe(0.8));
    fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
    fireEvent.keyUp(canvas, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(engine.edits()).toHaveLength(2));
    expect(engine.edits()[1]).toMatchObject({ kind: "setStepVelocity", channel: 2, step: 2 });
    expect((engine.edits()[1] as { velocity: number }).velocity).toBeCloseTo(0.9);
    fireEvent.keyDown(canvas, { key: "Delete" });
    await waitFor(() => expect(engine.edits()).toHaveLength(3));
    expect(engine.edits()[2]).toEqual({ kind: "clearStep", channel: 2, step: 2 });
    await waitFor(() => expect(engine.view.pattern.cells["2"][2]).toBeNull());
    // Backspace clears too; on an empty step it sends nothing.
    fireEvent.keyDown(canvas, { key: "Backspace" });
    fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
    fireEvent.keyUp(canvas, { key: "ArrowUp", altKey: true });
    await act(async () => {});
    expect(engine.edits()).toHaveLength(3);
  });

  it("the_hint_names_the_channel_and_step_under_the_pointer", async () => {
    setup(project([KICK, SNARE]));
    const canvas = await grid();
    fireEvent.pointerMove(canvas, { ...at(1, 10), pointerId: 1 });
    const hint =
      "Snare, step 11. Click to add a hit, right-click to clear it, drag up or down to change its velocity.";
    expect(canvas.getAttribute("data-hint")).toBe(hint);
    await waitFor(() => expect(screen.getByLabelText("Hint").textContent).toBe(hint));
    fireEvent.pointerMove(canvas, { ...at(0, 0), pointerId: 1 });
    await waitFor(() =>
      expect(screen.getByLabelText("Hint").textContent).toBe(
        "Kick, step 1. Click to add a hit, right-click to clear it, drag up or down to change its velocity.",
      ),
    );
  });

  it("the_live_region_announces_the_focused_step", async () => {
    setup(project([KICK], { 1: [null, null, null, null, 0.8] }));
    const canvas = await grid();
    const region = screen.getByTestId("step-grid-status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    act(() => canvas.focus());
    for (let i = 0; i < 4; i++) fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(region.textContent).toBe("Kick, step 5, on, velocity 80%");
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(region.textContent).toBe("Kick, step 6, off");
  });

  it("draws_once_a_step_and_again_only_while_a_hit_fades", async () => {
    // A hit on step 4 only.
    const { rec, drawsAt } = await setupPlayback(project([KICK], { 1: [null, null, null, 0.8] }));
    const first = rec.draws.length;
    expect(first).toBeGreaterThan(0);
    nextFrame();
    nextFrame();
    expect(rec.draws.length).toBe(first); // nothing changed

    expect(drawsAt(frame(240 + 10))).toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: 1, flash: 0 });
    expect(drawsAt(frame(240 + 200))).toBe(0); // the same step, with no hit

    // The output latency moves the column back to what is heard: 0.1 s at 120 BPM = 192 ticks.
    expect(drawsAt(frame(480 + 10, true, 4800))).toBe(0);
    expect(drawsAt(frame(480 + 200, true, 4800))).toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: 2, flash: 0 });

    // The hit flashes when it is heard, not when the engine renders it, and fades from there.
    expect(drawsAt(frame(720 + 10, true, 4800))).toBe(0);
    expect(drawsAt(frame(720 + 192, true, 4800))).toBe(1);
    expect(rec.draws.at(-1)!.playhead).toBe(3);
    expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
    expect(drawsAt(frame(720 + 192, true, 4800))).toBe(0); // the position stands still
    expect(drawsAt(frame(720 + 192 + 24, true, 4800))).toBe(1);
    expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.753, 2);
    expect(drawsAt(frame(720 + 192 + 230, true, 4800))).toBe(1);
    expect(drawsAt(frame(720 + 192 + 239, true, 4800))).toBe(0); // too small to see

    // The pattern loops: step 16 of a 16-step pattern is step 0 again.
    expect(drawsAt(frame(16 * 240 + 5))).toBe(1);
    expect(rec.draws.at(-1)!.playhead).toBe(0);
    // Stopped: one draw without the column, then rest.
    expect(drawsAt(frame(0, false))).toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: null, flash: 0 });
    expect(drawsAt(frame(0, false))).toBe(0);
    // Playback never rebuilt the cells.
    expect(new Set(rec.draws.slice(first - 1).map((d) => d.source)).size).toBe(1);
  });

  it("waits_for_the_start_of_playback_to_be_heard_before_a_hit_flashes", async () => {
    // One step, so the pattern loops four times within the latency: half a second, 960 ticks.
    const { rec, drawsAt } = await setupPlayback(project([KICK], { 1: [0.8] }, 1));
    expect(drawsAt(frame(0, true, 24_000))).toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: 0, flash: 0 });
    for (const ticks of [240, 480, 720, 959]) expect(drawsAt(frame(ticks, true, 24_000)), `at ${ticks}`).toBe(0);
    expect(drawsAt(frame(960, true, 24_000))).toBe(1);
    expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
  });

  it("flashes_a_swung_hit_when_it_sounds_in_every_loop", async () => {
    // Fifteen steps: swing counts from the start of each loop, not of playback.
    const view = project([KICK], { 1: [0.8, 0.8] }, 15);
    view.pattern.swing = 0.5;
    const { rec, drawsAt } = await setupPlayback(view);
    for (const loop of [0, 3600]) {
      expect(drawsAt(frame(loop)), "the first step is on time").toBe(1);
      expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
      expect(drawsAt(frame(loop + 240))).toBe(1);
      expect(rec.draws.at(-1)).toMatchObject({ playhead: 1, flash: 0 });
      expect(drawsAt(frame(loop + 299)), "the second waits 60 ticks").toBe(0);
      expect(drawsAt(frame(loop + 300))).toBe(1);
      expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
    }
  });

  it("does_not_flash_a_silent_channel_or_show_an_unavailable_song", async () => {
    const { rec, drawsAt, setPlayMode } = await setupPlayback(
      project([{ ...KICK, mute: true }, SNARE], { 1: [null, 0.8, 0.8], 2: [null, null, 0.8] }),
    );
    // Only the muted channel has a hit here: one draw for the column.
    expect(drawsAt(frame(240))).toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: 1, flash: 0 });
    expect(drawsAt(frame(260))).toBe(0);
    // Both have one here: the column flashes, and the muted channel's steps are marked.
    expect(drawsAt(frame(480))).toBe(1);
    expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
    expect([0, 1].map((row) => flagsIn(rec.draws.at(-1)!, row, 2) & FLAG_SILENT)).toEqual([FLAG_SILENT, 0]);

    setPlayMode("song");
    expect(drawsAt(frame(480)), "the change shows at once").toBe(1);
    expect(rec.draws.at(-1)).toMatchObject({ playhead: null, flash: 0 });
    expect(drawsAt(frame(500))).toBe(0);
    setPlayMode("pattern");
    expect(drawsAt(frame(480))).toBe(1);
    expect(rec.draws.at(-1)!.flash).toBeCloseTo(0.95, 2);
  });

  it("focus shows only while the grid has keyboard focus", async () => {
    const { rec } = setup(project([KICK]));
    const canvas = await grid();
    nextFrame();
    expect(flagsIn(rec.draws.at(-1)!, 0, 0) & FLAG_FOCUS).toBe(0);
    act(() => canvas.focus());
    nextFrame();
    expect(flagsIn(rec.draws.at(-1)!, 0, 0) & FLAG_FOCUS).toBe(FLAG_FOCUS);
    act(() => canvas.blur());
    nextFrame();
    expect(flagsIn(rec.draws.at(-1)!, 0, 0) & FLAG_FOCUS).toBe(0);
  });

  it("a_lost_webgl_context_is_rebuilt", async () => {
    const { rec } = setup(project([KICK]));
    const canvas = await grid();
    nextFrame();
    expect(rec.factory).toHaveBeenCalledTimes(1);
    const lost = new Event("webglcontextlost", { cancelable: true });
    act(() => {
      canvas.dispatchEvent(lost);
    });
    expect(lost.defaultPrevented).toBe(true);
    // Nothing is drawn while the context is gone.
    const before = rec.draws.length;
    act(() => {
      fireEvent.pointerMove(canvas, { ...at(0, 0), pointerId: 1 });
    });
    nextFrame();
    expect(rec.draws.length).toBe(before);

    act(() => {
      canvas.dispatchEvent(new Event("webglcontextrestored"));
    });
    expect(rec.factory).toHaveBeenCalledTimes(2);
    nextFrame();
    expect(rec.draws.length).toBe(before + 1);
  });

  it("the renderer is disposed when the grid goes away", async () => {
    const { rec, unmount } = setup(project([KICK]));
    await grid();
    expect(rec.renderers).toHaveLength(1);
    unmount();
    expect(rec.renderers[0].dispose).toHaveBeenCalled();
  });

  it("falls_back_to_canvas_2d_without_webgl2", async () => {
    const calls: string[] = [];
    const ctx2d = new Proxy(
      {},
      {
        get: (_t, prop) => (typeof prop === "string" ? (...args: unknown[]) => calls.push(`${prop}(${args.length})`) : undefined),
        set: () => true,
      },
    );
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(((kind: string) => (kind === "2d" ? ctx2d : null)) as never);
    setup(project([KICK], { 1: [1] }), { renderer: false });
    await grid();
    nextFrame();
    expect(getContext.mock.calls.map((c) => c[0])).toEqual(["webgl2", "2d"]);
    expect(calls.some((c) => c.startsWith("clearRect"))).toBe(true);
    expect(calls.some((c) => c.startsWith("fill"))).toBe(true);
  });
  it("alt_arrows_keep_the_velocity_within_0_and_1", async () => {
    // Step 1 is at full velocity, step 2 almost silent.
    const { engine } = setup(project([KICK], { 1: [1, 0.05] }));
    const canvas = await grid();
    act(() => canvas.focus());
    // Alt+Up at 1.0 has nowhere to go: nothing is sent.
    fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
    fireEvent.keyUp(canvas, { key: "ArrowUp", altKey: true });
    await act(async () => {});
    expect(engine.edits()).toEqual([]);
    // Alt+Down at 0.05 stops at 0 (still a hit, silent), not below.
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    fireEvent.keyDown(canvas, { key: "ArrowDown", altKey: true });
    fireEvent.keyUp(canvas, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(engine.edits()).toEqual([{ kind: "setStepVelocity", channel: 1, step: 1, velocity: 0 }]));
  });

  it("a_webgl2_renderer_that_cannot_be_built_falls_back_to_2d_on_a_fresh_canvas", async () => {
    const { fallback, failingGl } = setup(project([KICK], { 1: [1] }), { glFails: true });
    await waitFor(() => expect(fallback.factory).toHaveBeenCalledTimes(1));
    // A canvas that already handed out a WebGL2 context cannot give a 2D one: it is replaced.
    expect(failingGl).toHaveBeenCalledTimes(1);
    const twoD = fallback.factory.mock.calls[0][0] as unknown as HTMLCanvasElement;
    expect(twoD).not.toBe(failingGl.mock.calls[0][0]);
    expect(screen.getByLabelText("Step grid")).toBe(twoD);
    nextFrame();
    expect(fallback.draws.length).toBeGreaterThan(0);
    expect(velocityIn(fallback.draws.at(-1)!, 0, 0)).toBe(1);
  });

  it("a_lost_context_that_never_comes_back_falls_back_to_2d", async () => {
    const { rec, fallback } = setup(project([KICK], { 1: [1] }));
    const canvas = await grid();
    nextFrame();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => {
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      });
      act(() => vi.advanceTimersByTime(1900));
      expect(fallback.factory).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(200));
    } finally {
      vi.useRealTimers();
    }
    expect(fallback.factory).toHaveBeenCalledTimes(1);
    const fresh = screen.getByLabelText("Step grid");
    expect(fresh).not.toBe(canvas);
    expect(fallback.factory.mock.calls[0][0]).toBe(fresh);
    nextFrame();
    expect(fallback.draws.length).toBe(1);
    // The 2D grid takes clicks like the WebGL2 one did, and WebGL2 is not tried again.
    expect(rec.factory).toHaveBeenCalledTimes(1);
  });

  it("a_context_restored_in_time_stays_on_webgl2", async () => {
    const { rec, fallback } = setup(project([KICK]));
    const canvas = await grid();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => {
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      });
      act(() => vi.advanceTimersByTime(1000));
      act(() => {
        canvas.dispatchEvent(new Event("webglcontextrestored"));
      });
      act(() => vi.advanceTimersByTime(5000));
    } finally {
      vi.useRealTimers();
    }
    expect(fallback.factory).not.toHaveBeenCalled();
    expect(rec.factory).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Step grid")).toBe(canvas);
  });
});
