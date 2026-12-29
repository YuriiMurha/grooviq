import type { Locator, Page } from "@playwright/test";
import { cpus } from "node:os";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { patternChip } from "../e2e/patternHelpers";
import { expect, test, type Mock } from "../e2e/fixture";
import type { ArrangementOperation } from "../src/api/arrangement";
import { projectClipRect } from "../src/playlist/geometry";
import { viewport } from "../src/playlist/viewport";
import { audioDurationTicks } from "../src/playlist/audio/geometry";
import {
  BAR, CLIP_COUNT, DRAW_COLUMNS, DRAW_ROWS, EDIT_START, FIRST_DRAW_ID, GROUP_ROWS, ROW_HEIGHT, SNAP,
  groupClips, playlistProject, resizeClips, seedClips, trackId,
} from "./playlistFixture";

test.use({ seed: { project: playlistProject }, keepFrames: false });
// The roll runner also discovers *.bench.ts. Load this workload only with its own runner.
test.beforeEach(async ({ browserName, page }, testInfo) => {
  test.skip(testInfo.config.metadata.playlistTiming !== true || browserName !== "chromium", "Use the dedicated playlist timing config");
  await page.addInitScript(recordPlaylistUniforms);
});

type PassUniform = "waveformPass" | "groupPass";
// Timestamps share the page's clock. A later edit can supersede an undrawn update.
type EditSample = {
  released: number;
  invoked: number;
  replied: number | null;
  pages: number;
  pageMs: number;
  readbackEnd: number | null;
  enabled: number | null;
  uploads: { start: number; bytes: number }[];
  submitted: number | null;
  instances: number | null;
};
type FrameWindow = {
  edits: EditSample[];
  intervalsMs: number[];
  elapsedMs: number;
  draws: number;
  minClipInstances: number | null;
  maxClipInstances: number;
  groupCopyPasses: number;
  waveformPasses: number;
  maxWaveformInstances: number;
};

declare global {
  interface Window {
    playlistPassUniform: (location: WebGLUniformLocation) => PassUniform | undefined;
    finishReadbackProbe: () => Promise<{ separateTasks: boolean; edits: number; pages: number; patterns: number;
      projectViews: number; pagesAfterProjectView: number; pagesAfterEnabled: number; enabled: number; releaseToLastEnabledMs: number }>;
    playlistTiming: {
      start: (timestamp: number) => void;
      stop: () => FrameWindow;
    };
  }
}

// The renderer resolves these uniforms when it creates the program, before the timed fixture mounts.
function recordPlaylistUniforms() {
  const names = new WeakMap<WebGLUniformLocation, PassUniform>();
  const context = WebGL2RenderingContext.prototype;
  const getUniformLocation = context.getUniformLocation;
  context.getUniformLocation = function (program, name) {
    const location = getUniformLocation.call(this, program, name);
    if (location && (name === "waveformPass" || name === "groupPass")) names.set(location, name);
    return location;
  };
  window.playlistPassUniform = location => names.get(location);
}

async function instrument(canvas: Locator) {
  return canvas.evaluate(element => {
    const gl = (element as HTMLCanvasElement).getContext("webgl2");
    if (!gl || gl.isContextLost()) throw new Error("The playlist needs working WebGL 2 for this workload");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const drawInstanced = gl.drawArraysInstanced.bind(gl);
    const drawArrays = gl.drawArrays.bind(gl);
    const uniform1i = gl.uniform1i.bind(gl);
    let active: FrameWindow | undefined;
    let released = 0;
    element.addEventListener("pointerup", () => { released = performance.now(); }, true);
    const shell = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (name: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    shell.invoke = (name, ...args) => {
      if (!active) return invoke(name, ...args);
      const start = performance.now();
      if (name === "arrangement_edit") {
        active.edits.push({ released, invoked: start, replied: null, pages: 0, pageMs: 0,
          readbackEnd: null, enabled: null, uploads: [], submitted: null, instances: null });
      }
      const edit = active.edits.at(-1);
      const result = invoke(name, ...args);
      // Observe the existing promise. Do not insert waits between the controller's reads.
      if (edit && edit.enabled === null && ["arrangement_edit", "arrangement_view", "pattern_list", "project_view"].includes(name)) {
        void result.then(() => {
          const end = performance.now();
          if (name === "arrangement_edit") edit.replied = end;
          else if (edit.replied !== null) {
            edit.readbackEnd = end;
            if (name === "arrangement_view") {
              edit.pages++;
              edit.pageMs += end - start;
            }
          }
        }, () => { /* The edit assertions below check the actual outcome. */ });
      }
      return result;
    };
    new MutationObserver(() => {
      const edit = active?.edits.at(-1);
      if (edit && edit.replied !== null && edit.enabled === null && element.getAttribute("aria-disabled") === "false") {
        edit.enabled = performance.now();
      }
    }).observe(element, { attributes: true, attributeFilter: ["aria-disabled"] });

    // A clip instance contains eight floats. Match the size against the submitted count
    // afterwards, since the renderer can upload before the canvas is re-enabled.
    gl.bufferData = new Proxy(gl.bufferData, {
      apply(target, context, args) {
        const edit = active?.edits.at(-1);
        const [binding, data, usage] = args;
        if (!edit || edit.replied === null || edit.submitted !== null || binding !== gl.ARRAY_BUFFER ||
            usage !== gl.STATIC_DRAW || !(data instanceof Float32Array)) return Reflect.apply(target, context, args);
        edit.uploads.push({ start: performance.now(), bytes: data.byteLength });
        return Reflect.apply(target, context, args);
      },
    });

    let mainClipPassPending = false, waveform = false, copy = false;
    // Only the playlist context. No synchronous readbacks or per-frame GL queries.
    gl.uniform1i = (location, value) => {
      uniform1i(location, value);
      const name = location ? window.playlistPassUniform(location) : undefined;
      if (name === "waveformPass") waveform = value === 1;
      if (name === "groupPass") copy = value === 2;
    };
    gl.drawArrays = (mode, first, count) => {
      drawArrays(mode, first, count);
      // The non-instanced grid precedes the scene's primary clip draw.
      mainClipPassPending = true;
    };
    gl.drawArraysInstanced = (mode, first, count, instances) => {
      drawInstanced(mode, first, count, instances);
      if (waveform) {
        if (active) {
          active.waveformPasses++;
          active.maxWaveformInstances = Math.max(active.maxWaveformInstances, instances);
        }
        return;
      }
      if (copy) {
        if (active) active.groupCopyPasses++;
        return;
      }
      if (mainClipPassPending) {
        mainClipPassPending = false;
        if (!active) return;
        // First primary clip submission after re-enable, not GPU completion or presentation.
        const edit = active.edits.at(-1);
        if (edit && edit.enabled !== null && edit.submitted === null) {
          edit.submitted = performance.now();
          edit.instances = instances;
        }
        active.draws++;
        active.minClipInstances = Math.min(active.minClipInstances ?? instances, instances);
        active.maxClipInstances = Math.max(active.maxClipInstances, instances);
      }
    };
    let frame = 0, start = 0, previous = 0;
    const sample = (now: number) => {
      if (!active) return;
      active.intervalsMs.push(now - previous);
      previous = now;
      frame = requestAnimationFrame(sample);
    };
    window.playlistTiming = {
      start(timestamp) {
        if (active) throw new Error("A playlist timing phase is already running");
        active = { edits: [], intervalsMs: [], elapsedMs: 0, draws: 0, minClipInstances: null, maxClipInstances: 0, groupCopyPasses: 0,
          waveformPasses: 0, maxWaveformInstances: 0 };
        previous = timestamp;
        start = performance.now();
        frame = requestAnimationFrame(sample);
      },
      stop() {
        if (!active) throw new Error("No playlist timing phase is running");
        cancelAnimationFrame(frame);
        const result = active;
        result.elapsedMs = performance.now() - start;
        active = undefined;
        return result;
      },
    };
    return { kind: "webgl2", glVersion: String(gl.getParameter(gl.VERSION)),
      renderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : null,
      vendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : null,
      contextAttributes: gl.getContextAttributes(), userAgent: navigator.userAgent };
  });
}

function editSummary(samples: EditSample[], expected: number) {
  expect(samples).toHaveLength(expected);
  const completed = samples.map(edit => {
    const { released, invoked, replied, readbackEnd, enabled, submitted, instances } = edit;
    if (!released || replied === null || released > invoked || invoked > replied) throw new Error("Missing edit receipt");
    const lastRead = readbackEnd ?? replied;
    if (lastRead < replied || (enabled !== null && lastRead > enabled) ||
        (submitted !== null && (enabled === null || submitted < enabled))) {
      throw new Error("Out-of-order edit observations");
    }
    const upload = instances === null ? undefined : edit.uploads.find(item => item.bytes === instances * 32);
    return { beforeInvoke: invoked - released, command: replied - invoked, readback: lastRead - replied,
      lastReadToEnabled: enabled === null ? null : enabled - lastRead,
      replyToUpload: upload ? upload.start - replied : null,
      releaseToEnabled: enabled === null ? null : enabled - released,
      enabledToSubmit: submitted === null || enabled === null ? null : submitted - enabled,
      releaseToSubmit: submitted === null ? null : submitted - released,
      pages: edit.pages, pageMs: edit.pageMs };
  });
  const stats = (key: keyof typeof completed[number]) => {
    const sorted = completed.map(row => row[key]).filter(value => value !== null).sort((a, b) => a - b);
    if (!sorted.length) return { count: 0 };
    return { count: sorted.length, min: sorted[0], median: sorted[Math.ceil(sorted.length / 2) - 1],
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
  };
  return { beforeInvokeMs: stats("beforeInvoke"), mockCommandMs: stats("command"),
    readbackMs: stats("readback"), pages: stats("pages"), mockPageMsWithinReadback: stats("pageMs"),
    lastReadToEnabledMs: stats("lastReadToEnabled"), releaseToEnabledMs: stats("releaseToEnabled"),
    replyToUploadMs: stats("replyToUpload"), enabledToSubmitMs: stats("enabledToSubmit"),
    releaseToSubmitMs: stats("releaseToSubmit") };
}

// Separate from the frame series: do not pace the main workload or change its replies.
async function probeReadbacks(canvas: Locator, separateTasks: boolean) {
  return canvas.evaluate((element, separate) => {
    const shell = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (name: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let pending = 0, activity = 0, edits = 0, pages = 0, patterns = 0, projectViews = 0;
    let released = 0, lastEnabled = 0;
    element.addEventListener("pointerup", () => { released = performance.now(); }, { once: true, capture: true });
    let pagesAfterProjectView = 0, pagesAfterEnabled = 0, enabled = 0;
    const observer = new MutationObserver(() => {
      activity++;
      if (edits && element.getAttribute("aria-disabled") === "false") { enabled++; lastEnabled = performance.now(); }
    });
    observer.observe(element, { attributes: true, attributeFilter: ["aria-disabled"] });
    const channel = new MessageChannel();
    const deliveries: (() => void)[] = [];
    channel.port1.onmessage = () => deliveries.shift()!();
    shell.invoke = (name, ...args) => {
      if (!["arrangement_edit", "arrangement_view", "pattern_list", "project_view"].includes(name)) return invoke(name, ...args);
      if (name === "arrangement_edit") edits++;
      if (name === "arrangement_view") {
        pages++;
        if (projectViews) pagesAfterProjectView++;
        if (enabled) pagesAfterEnabled++;
      }
      if (name === "pattern_list") patterns++;
      pending++;
      activity++;
      const reply = invoke(name, ...args);
      const delivered = separate ? reply.then(value => new Promise(resolve => {
        deliveries.push(() => resolve(value));
        channel.port2.postMessage(null);
      })) : reply;
      void delivered.then(() => {
        if (name === "project_view") projectViews++;
        pending--;
        activity++;
      }, () => { pending--; activity++; });
      return delivered;
    };
    window.finishReadbackProbe = async () => {
      try {
        let stable = 0;
        const deadline = performance.now() + 10_000;
        while (stable < 4) {
          if (performance.now() > deadline) throw new Error("Playlist did not settle");
          const at = activity;
          await new Promise(requestAnimationFrame);
          stable = edits && !pending && at === activity && element.getAttribute("aria-disabled") === "false" ? stable + 1 : 0;
        }
        if (!released || lastEnabled < released) throw new Error("Missing release or re-enable");
        return { separateTasks: separate, edits, pages, patterns, projectViews, pagesAfterProjectView, pagesAfterEnabled,
          enabled, releaseToLastEnabledMs: lastEnabled - released };
      } finally {
        observer.disconnect();
        shell.invoke = invoke;
        channel.port1.close();
        channel.port2.close();
      }
    };
  }, separateTasks);
}

async function afterPaint(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function phase<T>(page: Page, operation: () => Promise<T>) {
  await page.evaluate(async () => {
    // Chromium can repeat the first timestamp after idle. Warm up before sending
    // input so every interval during the operation still has to be positive.
    const first = await new Promise<number>(requestAnimationFrame);
    let now = await new Promise<number>(requestAnimationFrame);
    while (now === first) now = await new Promise<number>(requestAnimationFrame);
    window.playlistTiming.start(now);
  });
  let frames: FrameWindow;
  let result: T;
  try {
    result = await operation();
    await afterPaint(page);
  } finally {
    frames = await page.evaluate(() => window.playlistTiming.stop());
  }
  expect(frames.intervalsMs.length).toBeGreaterThanOrEqual(3);
  expect(frames.intervalsMs.every(ms => Number.isFinite(ms) && ms > 0)).toBe(true);
  const sorted = [...frames.intervalsMs].sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1];
  return { ...frames, samples: sorted.length, medianMs: percentile(0.5), p95Ms: percentile(0.95),
    maxMs: sorted[sorted.length - 1], result };
}

const { tracks, audioAssets } = playlistProject.arrangement!;
const trackRows = new Map(tracks.map((track, row) => [track.id, row]));

async function geometry(canvas: Locator, zoom: Locator, clips: typeof seedClips) {
  const { box, visibleBox, devicePixelRatio, canvasWidth, canvasHeight, scrollLeft, scrollTop } = await canvas.evaluate(element => {
    const scroll = element.closest(".playlist-scroll")!;
    const { x, y } = element.getBoundingClientRect();
    const { width, height } = element as HTMLCanvasElement;
    const box = { x, y, width: scroll.clientWidth, height: scroll.clientHeight };
    let left = Math.max(x, 0), top = Math.max(y, 0);
    let right = Math.min(x + box.width, document.documentElement.clientWidth);
    let bottom = Math.min(y + box.height, document.documentElement.clientHeight);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      const rect = parent.getBoundingClientRect();
      if (overflowX !== "visible") {
        left = Math.max(left, rect.left + parent.clientLeft);
        right = Math.min(right, rect.left + parent.clientLeft + parent.clientWidth);
      }
      if (overflowY !== "visible") {
        top = Math.max(top, rect.top + parent.clientTop);
        bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight);
      }
    }
    const visibleBox = { left: left - x, top: top - y, right: right - x, bottom: bottom - y };
    return { box, visibleBox, devicePixelRatio: window.devicePixelRatio, canvasWidth: width, canvasHeight: height,
      scrollLeft: scroll.scrollLeft, scrollTop: scroll.scrollTop };
  });
  const pixelsPerBar = Number(await zoom.inputValue());
  const view = viewport(box.width, box.height, scrollLeft, scrollTop, pixelsPerBar, BAR);
  const intersectingByKind = { pattern: 0, audio: 0, automation: 0 };
  for (const { track, startTick, content } of clips) {
    const lengthTicks = content.type === "audio"
      ? audioDurationTicks(content.sourceEnd - content.sourceStart, audioAssets[0].sourceRate, playlistProject.bpm)
      : content.lengthTicks;
    const rect = projectClipRect({ startTick, trackIndex: trackRows.get(track)!, lengthTicks }, view);
    if (rect.x < visibleBox.right && rect.x + rect.width > visibleBox.left &&
        rect.y < visibleBox.bottom && rect.y + rect.height > visibleBox.top) {
      intersectingByKind[content.type]++;
    }
  }
  return { box, visibleBox, canvasWidth, canvasHeight, devicePixelRatio, pixelsPerBar, scrollLeft, scrollTop,
    intersectingByKind, intersecting: Object.values(intersectingByKind).reduce((sum, count) => sum + count, 0) };
}

async function edits(mock: Mock) {
  const calls = await mock.calls("arrangement_edit");
  return calls.map(call => JSON.parse(String(call.args.editsJson)) as ArrangementOperation[]);
}

const canonical = (mock: Mock) => mock.eval<{ revision: number; clips: typeof seedClips }>(
  "(m) => ({ revision: m.workspaceSnapshot().revision, clips: m.state.project.arrangement.clips })",
);

test("measures real Playlist input with a dense silent arrangement", async ({ app, mock, browser }, testInfo) => {
  await expect(patternChip(app)).toHaveAttribute("aria-busy", "false");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  const zoom = playlist.getByRole("slider", { name: "Playlist zoom" });
  const play = app.getByRole("button", { name: "Play", exact: true });
  const ready = () => expect(canvas).toHaveAttribute("aria-disabled", "false");
  await ready();
  await expect(playlist.getByRole("status")).toHaveText(`${CLIP_COUNT} clips`);
  await expect(canvas).toHaveAttribute("data-renderer", "webgl2");
  const identity = await instrument(canvas);
  const gpu = testInfo.config.metadata.gpu === true;
  const namedHardware = /Apple [MA]\d|GeForce|Quadro|Radeon|Intel.*(?:Arc|Iris|UHD|HD Graphics)|Adreno|Mali/i.test(identity.renderer ?? "")
    && !/swiftshader|llvmpipe|software|softpipe|warp|basic render/i.test(identity.renderer ?? "");
  const mode = gpu && namedHardware && !/HeadlessChrome/i.test(identity.userAgent) ? "owner-gpu" : "advisory";
  const before = await canonical(mock);
  expect(before.clips).toHaveLength(CLIP_COUNT);
  const regular = await geometry(canvas, zoom, before.clips);
  const baseline = await phase(app, () => delay(900));
  const movedPointer = { x: regular.box.x + Math.floor(regular.box.width / 2), y: regular.box.y + 50 };

  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  const scroll = await phase(app, async () => {
    await app.mouse.move(movedPointer.x, movedPointer.y);
    for (let index = 0; index < 4; index++) {
      await app.mouse.wheel(24, ROW_HEIGHT);
      await afterPaint(app);
    }
  });
  const scrolled = await geometry(canvas, zoom, before.clips);
  expect([scrolled.scrollLeft, scrolled.scrollTop]).toEqual([4 * 24, 4 * ROW_HEIGHT]);
  await app.mouse.wheel(-scrolled.scrollLeft, -scrolled.scrollTop);
  await expect.poll(() => canvas.evaluate(element => {
    const scroll = element.closest(".playlist-scroll")!;
    return [scroll.scrollLeft, scroll.scrollTop];
  })).toEqual([0, 0]);
  const zoomSteps = [["ArrowRight", 216], ["ArrowRight", 240], ["ArrowLeft", 216], ["ArrowLeft", 192], ["Home", 96]] as const;
  const zoomChange = await phase(app, async () => {
    for (const [key, pixelsPerBar] of zoomSteps) {
      await zoom.press(key);
      await expect(zoom).toHaveValue(String(pixelsPerBar));
      await afterPaint(app);
    }
  });
  const zoomed = await geometry(canvas, zoom, before.clips);
  expect(zoomed.intersectingByKind.audio).toBeGreaterThan(0);
  expect(zoomed.intersectingByKind.automation).toBeGreaterThan(0);
  expect(zoomChange.waveformPasses).toBeGreaterThan(0);
  expect(zoomChange.maxWaveformInstances).toBeGreaterThan(1);

  // Leave room for the selected clip's dock and waveform canvas in the same browser viewport.
  const automationLayout = { minHeightPx: 0, flexBasisPx: 520 };
  await playlist.evaluate((element, layout) => {
    element.style.minHeight = `${layout.minHeightPx}px`;
    element.style.flexBasis = `${layout.flexBasisPx}px`;
  }, automationLayout);
  await afterPaint(app);
  const graph = playlist.getByRole("group", { name: "Automation curve" });
  const point = graph.getByRole("button", { name: /^Point at tick 480,/ });
  const automationPreview = await phase(app, async () => {
    await app.mouse.click(zoomed.box.x + 60, zoomed.box.y + 32);
    await expect(graph).toHaveAttribute("aria-disabled", "false");
    await point.scrollIntoViewIfNeeded();
    const location = await point.evaluate(element => {
      const box = element.getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, receivesPointer: hit === element, hitLabel: hit?.getAttribute("aria-label") };
    });
    expect(location, "automation point centre must receive pointer input").toMatchObject({ receivesPointer: true });
    const canvasGeometry = await geometry(canvas, zoom, before.clips);
    expect(canvasGeometry.intersectingByKind.audio).toBeGreaterThan(0);
    expect(canvasGeometry.intersectingByKind.automation).toBeGreaterThan(0);
    await app.mouse.move(location.x, location.y);
    await app.mouse.down();
    await app.mouse.move(location.x + 30, location.y + 16, { steps: 8 });
    await expect(point).toHaveCount(0);
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await afterPaint(app);
    await app.keyboard.press("Escape");
    await app.mouse.up();
    await expect(point).toBeVisible();
    return canvasGeometry;
  });
  expect(automationPreview.waveformPasses).toBeGreaterThan(0);
  expect(await edits(mock)).toEqual([]);
  await app.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await playlist.getByRole("button", { name: "Select", exact: true }).click();
  const { box: automationBox } = automationPreview.result;
  await app.mouse.click(automationBox.x + 84, automationBox.y + 6);
  await expect(graph).toHaveCount(0);
  await playlist.evaluate(element => { element.style.minHeight = ""; element.style.flexBasis = ""; });

  // The shipped timeline is shorter than 20 rows. Enlarge only this test's input surface.
  const regularViewport = app.viewportSize()!;
  const tallLayout = { stages: ["tallBaseline", "marquee", "groupDrag"], viewportHeightPx: 1700, flexBasisPx: 1480 };
  const tallViewport = { ...regularViewport, height: tallLayout.viewportHeightPx };
  await app.setViewportSize(tallViewport);
  await playlist.evaluate((element, basis) => { element.style.flexBasis = `${basis}px`; }, tallLayout.flexBasisPx);
  await afterPaint(app);
  const tall = await geometry(canvas, zoom, before.clips);
  expect([tall.scrollLeft, tall.scrollTop], "marquee should start at timeline origin").toEqual([0, 0]);
  const at = (x: number, y: number) => ({ x: tall.box.x + x, y: tall.box.y + y });
  const marqueeEnd = at(702, GROUP_ROWS * ROW_HEIGHT - 2);
  expect(tall.box.height).toBeGreaterThan(GROUP_ROWS * ROW_HEIGHT);
  expect(marqueeEnd.y).toBeLessThan(tallViewport.height);

  const tallBaseline = await phase(app, () => delay(900));
  const marqueeStart = at(84, 6);
  await app.mouse.move(marqueeStart.x, marqueeStart.y);
  await app.mouse.down();
  expect(await canvas.boundingBox(), "canvas position when the marquee captures the pointer").toMatchObject(tall.box);
  await app.mouse.move(marqueeEnd.x, marqueeEnd.y, { steps: 10 });
  const marquee = playlist.locator(".playlist-marquee");
  const marqueeBox = await marquee.boundingBox();
  expect(marqueeBox, "marquee dimensions with the pointer held").toMatchObject({
    width: marqueeEnd.x - marqueeStart.x, height: marqueeEnd.y - marqueeStart.y,
  });
  await app.mouse.up();
  await expect(playlist.getByText("1000 selected", { exact: true })).toBeVisible();
  const first = playlist.locator(".playlist-labels").getByText(groupClips[0].name, { exact: true });
  const labelLeft = () => first.evaluate(element => Number.parseFloat(element.style.left));
  const initialLeft = await labelLeft();
  const anchor = at(99, 40);
  const moveTicks = 2 * SNAP;
  const movePx = moveTicks * tall.pixelsPerBar / BAR;
  // Keep crossing snap boundaries throughout the hold, and release exactly two snaps right.
  const dragSnaps = [1, 2, 3, 4, 5, 6, 7, 8, 7, 6, 5, 4, 3, 2];
  const snapPx = SNAP * tall.pixelsPerBar / BAR;
  const requestedHoldMs = 2_000;
  let heldAt = 0;
  const groupDrag = await phase(app, async () => {
    await app.mouse.move(anchor.x, anchor.y);
    await app.mouse.down();
    heldAt = performance.now();
    for (const [index, snaps] of dragSnaps.entries()) {
      const target = heldAt + (index + 1) * requestedHoldMs / dragSnaps.length;
      await delay(Math.max(0, target - performance.now()));
      await app.mouse.move(anchor.x + snaps * snapPx, anchor.y);
    }
    await expect.poll(labelLeft).toBeCloseTo(initialLeft + movePx, 0);
    expect(await edits(mock)).toHaveLength(0);
    return { pointerMoves: dragSnaps.length, heldMsBeforeRelease: performance.now() - heldAt };
  });
  await app.mouse.up();
  const releasedMs = performance.now() - heldAt;
  const expectedMoves = groupClips.map(clip => ({ kind: "move", clip: clip.id, track: clip.track, startTick: clip.startTick + moveTicks }));
  await ready();
  expect(await edits(mock)).toEqual([expectedMoves]);
  const moved = await canonical(mock);
  const movedClips = [...groupClips.map(clip => ({ ...clip, startTick: clip.startTick + moveTicks })),
    ...before.clips.slice(groupClips.length)];
  expect(moved.revision).toBe(before.revision + 1);
  expect(moved.clips).toEqual(movedClips);
  const afterGroup = await geometry(canvas, zoom, moved.clips);

  await playlist.evaluate(element => { element.style.flexBasis = ""; });
  await app.setViewportSize(regularViewport);
  await afterPaint(app);
  const restored = await geometry(canvas, zoom, moved.clips);
  const editScrollLeft = EDIT_START * restored.pixelsPerBar / BAR;
  await app.mouse.move(restored.box.x + 40, restored.box.y + 40);
  await app.mouse.wheel(editScrollLeft, 0);
  await expect.poll(() => canvas.evaluate(element => element.closest(".playlist-scroll")!.scrollLeft)).toBe(editScrollLeft);
  await afterPaint(app);
  const editGeometry = await geometry(canvas, zoom, moved.clips);
  const editPoint = (tick: number, insetPx = 0) => ({
    x: editGeometry.box.x + tick * editGeometry.pixelsPerBar / BAR - editGeometry.scrollLeft + insetPx,
    y: editGeometry.box.y + 40,
  });
  expect(editGeometry.box.height).toBeGreaterThan(ROW_HEIGHT);
  expect(editPoint(resizeClips.at(-1)!.startTick + BAR).x).toBeLessThan(editGeometry.box.x + editGeometry.box.width);

  let currentEditRow = 0;
  const scrollToEditRow = async (row: number) => {
    if (row === currentEditRow) return;
    await app.mouse.wheel(0, (row - currentEditRow) * ROW_HEIGHT);
    await expect.poll(() => canvas.evaluate(element => element.closest(".playlist-scroll")!.scrollTop)).toBe(row * ROW_HEIGHT);
    await afterPaint(app);
    currentEditRow = row;
  };
  const resize = await phase(app, async () => {
    for (const clip of resizeClips) {
      await scrollToEditRow(clip.track - trackId(0));
      const centre = editPoint(clip.startTick + SNAP);
      const edge = editPoint(clip.startTick + clip.content.lengthTicks, -2);
      await app.mouse.click(centre.x, centre.y);
      await app.mouse.move(edge.x, edge.y);
      await app.mouse.down();
      await app.mouse.move(edge.x + snapPx, edge.y, { steps: 3 });
      await app.mouse.up();
      await ready();
    }
  });
  const expectedResizes = resizeClips.map(clip => ({ kind: "resize", clip: clip.id, startTick: clip.startTick,
    content: { ...clip.content, lengthTicks: clip.content.lengthTicks + SNAP } }));
  expect((await edits(mock)).slice(1)).toEqual(expectedResizes.map(edit => [edit]));

  await playlist.getByRole("button", { name: "Draw", exact: true }).click();
  // The resized tracks have only one snap free between clips. Measure the same
  // 50 full-bar draws on the next tracks, without triggering automatic relocation.
  const firstDrawRow = GROUP_ROWS;
  const drawTargets = Array.from({ length: DRAW_ROWS * DRAW_COLUMNS }, (_, index) => ({
    row: firstDrawRow + Math.floor(index / DRAW_COLUMNS), tick: EDIT_START + (index % DRAW_COLUMNS + 1) * BAR,
  }));
  await app.mouse.move(editGeometry.box.x + 40, editGeometry.box.y + 40);
  await scrollToEditRow(firstDrawRow);
  const draw = await phase(app, async () => {
    for (const { tick, row } of drawTargets) {
      await scrollToEditRow(row);
      const point = editPoint(tick, 6);
      await app.mouse.click(point.x, point.y);
      await ready();
    }
  });
  const drawnClips = drawTargets.map(({ tick, row }, index) => ({ id: FIRST_DRAW_ID + index, track: trackId(row),
    name: playlistProject.pattern.name, startTick: tick, muted: false,
    content: { type: "pattern" as const, pattern: 0, offsetTick: 0, lengthTicks: BAR } }));
  expect((await edits(mock)).slice(1 + resizeClips.length)).toEqual(drawnClips.map(({ track, name, startTick, muted, content }) =>
    [{ kind: "createClip", track, name, startTick, muted, content }]));

  const last = await canonical(mock);
  const resized = new Map(expectedResizes.map(edit => [edit.clip, edit.content]));
  expect(last.clips).toEqual([...movedClips.map(clip => ({ ...clip, content: resized.get(clip.id) ?? clip.content })),
    ...drawnClips]);
  expect(last.revision - before.revision).toBe(1 + resizeClips.length + drawTargets.length);
  await expect(playlist.getByRole("status")).toHaveText(`${CLIP_COUNT + drawTargets.length} clips`);

  for (const frames of [scroll, zoomChange, groupDrag, resize, draw]) {
    expect(frames.draws).toBeGreaterThan(0);
    expect(frames.maxClipInstances).toBeGreaterThan(0);
  }
  const phases = { baseline, scroll, zoomChange, automationPreview, tallBaseline, groupDrag, resize, draw };
  const budgets = Object.fromEntries(Object.entries(phases).map(([name, frames]) => {
    const idle = ["tallBaseline", "groupDrag"].includes(name) ? tallBaseline : baseline;
    const intervalMs = idle.medianMs;
    return [name, { intervalMs, p95LimitMs: 1.05 * intervalMs, maxLimitMs: 2 * intervalMs,
      withinBudget: frames.p95Ms <= 1.05 * intervalMs && frames.maxMs <= 2 * intervalMs }];
  }));
  const editTiming = { resize: editSummary(resize.edits, resizeClips.length), draw: editSummary(draw.edits, drawTargets.length) };
  const final = await geometry(canvas, zoom, last.clips);
  const limitations = [
    "Main series uses same-task mock replies. Readback ends at first re-enable. A second reload after adoption is outside this measurement.",
    "Six extra draws time release to last re-enable, confirmed by four idle frames. MessageChannel models scheduling only.",
    "Reply to bufferData entry includes packing and overlaps the other intervals.",
    "Submission ends at the primary clip pass, before presentation.",
    ...(gpu ? [] : ["Hosted Chromium uses SwiftShader software WebGL."]),
  ];
  const report = { schemaVersion: 2, limitations, cpu: cpus()[0]?.model, editTiming, mode, gpuRequested: gpu, namedHardware, configuration: testInfo.config.metadata,
    browser: { version: browser.version(), ...identity },
    phases, budgets,
    layoutOverrides: { automationPreview: automationLayout, tallTimeline: tallLayout },
    geometry: { regular, scrolled, zoomed, automation: automationPreview.result, tallViewport, tall, afterGroup, editGeometry,
      final },
    operations: { tracks: tracks.length, initialClips: before.clips.length, finalClips: last.clips.length,
      scrollWheelEvents: 4, zoomPixelsPerBar: zoomSteps.map(([, value]) => value), selected: expectedMoves.length,
      moved: expectedMoves.length, moveTicks, requestedHoldMs,
      releaseElapsedMs: releasedMs, moveBatches: 1, resized: expectedResizes.length, drawn: drawnClips.length,
      committedRevisions: last.revision - before.revision, mixedDuringMockPlayback: true, automationPointPreviewCanceled: true } };
  // Preserve all main samples even if an extra draw fails or the browser times out.
  await writeFile(testInfo.outputPath("playlist-timing.json"), JSON.stringify({ ...report, readbackProbe: null }) + "\n");
  const readbackProbe = [];
  for (const [index, separate] of [false, true, true, false, false, true].entries()) {
    await scrollToEditRow(firstDrawRow + DRAW_ROWS + Math.floor(index / 2));
    await afterPaint(app);
    const point = editPoint(EDIT_START + (index % 2 + 1) * BAR, 6);
    await probeReadbacks(canvas, separate);
    await app.mouse.click(point.x, point.y);
    const sample = await app.evaluate(() => window.finishReadbackProbe());
    expect(sample.edits).toBe(1);
    readbackProbe.push(sample);
    await expect(playlist.getByRole("status")).toHaveText(`${last.clips.length + index + 1} clips`);
  }
  const complete = { ...report, readbackProbe };
  const json = JSON.stringify(complete);
  await writeFile(testInfo.outputPath("playlist-timing.json"), json + "\n");
  await testInfo.attach("playlist-timing", { body: json, contentType: "application/json" });
  console.log(`playlist-timing ${JSON.stringify(complete, (key, value) => key === "edits" ? undefined : value)}`);
  if (gpu) expect(mode, `Hardware WebGL required. Renderer: ${identity.renderer}`).toBe("owner-gpu");
});
