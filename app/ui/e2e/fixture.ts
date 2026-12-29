import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type deviceParams from "../../../tests/fixtures/device-params.json";
import { IPC_LIMITS } from "../src/api/generated/contract";
import type { EventArgs } from "../src/api/ipc";
import { isCompactWindow } from "../src/layout/compactWindow";
import { keepWebglFrames } from "./webglProbe";
import { installMockTauri, type MockChannel, type MockProject, type MockSeed } from "./mockTauri";

/** The sampler's parameter ids, ranges and defaults, as the engine has them (the fixture the
 * Rust tests keep in step with `grooviq_dsp::sampler`). */
const DEVICE_PARAMS = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/device-params.json", import.meta.url), "utf8"),
) as typeof deviceParams;
const SAMPLER_PARAMS = DEVICE_PARAMS.sampler;
/** The synth's parameter ids, ranges and defaults, in the engine's order. */
export const SYNTH_PARAMS = DEVICE_PARAMS.synth;
/** Every synth factory preset's 40 values in SPEC order (dsp/tests/params_fixture.rs writes it). */
export const SYNTH_PRESETS = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/synth-presets.json", import.meta.url), "utf8"),
) as Record<string, number[]>;
export const mockSeed = (seed: MockSeed = {}) => ({
  samplerParams: SAMPLER_PARAMS,
  synthParams: SYNTH_PARAMS,
  synthPresets: SYNTH_PRESETS,
  ...seed,
  ipcLimits: IPC_LIMITS,
});
/** A preset's values by parameter id. */
export const presetValues = (name: string): Record<string, number> =>
  Object.fromEntries(SYNTH_PARAMS.map((p, i) => [p.id, SYNTH_PRESETS[name][i]]));

/** A project with these channels (named after their sample files) and hits. */
export function project(
  names: string[],
  hits: Record<number, number[]> = {},
  extra: Partial<MockProject> = {},
): MockProject {
  const channels: MockChannel[] = names.map((name, i) => ({
    id: i + 1,
    name,
    color: i % 6,
    sample: `/qa/sounds/${name}.wav`,
    embedded: true,
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    sampler: {},
  }));
  const notes = Object.entries(hits).flatMap(([id, steps]) =>
    steps.map((step) => ({ channel: Number(id), tick: step * 240, velocity: 0.8 })),
  );
  return {
    name: "QA beat",
    bpm: 120,
    timeSignature: { beats: 4, unit: 4 },
    channels,
    pattern: { id: 0, name: "Pattern 1", steps: 16, swing: 0, notes },
    nextId: channels.length + 1,
    ...extra,
  };
}

/** Sound files for every channel name, for adding or relinking them. */
export function soundsFor(names: string[]): MockSeed["files"] {
  return Object.fromEntries(names.map((n) => [`/qa/sounds/${n}.wav`, { kind: "sample" as const }]));
}

/** Canonical RIFF/WAVE with a 44-byte header and no metadata chunks. Pass signed PCM16
 * integers for mono or pairs for stereo; the default specimen is stereo. */
export function generatedWav({
  rate = 32000,
  samples = [[32767, -32768], [-16384, 16384], [8192, -8192], [0, 4096], [24576, 8192], [-8192, -24576], [8192, 0], [-32768, 32767]],
}: { rate?: number; samples?: readonly number[] | readonly (readonly [number, number])[] } = {}): number[] {
  const channels = typeof samples[0] === "number" ? 1 : 2;
  const bytesPerFrame = channels * 2;
  const dataBytes = samples.length * bytesPerFrame;
  const bytes = new ArrayBuffer(44 + dataBytes);
  const header = new DataView(bytes);
  const mark = (offset: number, fourcc: string) => {
    for (let index = 0; index < fourcc.length; index++) header.setUint8(offset + index, fourcc.charCodeAt(index));
  };
  mark(0, "RIFF");
  header.setUint32(4, bytes.byteLength - 8, true);
  mark(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, channels, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * bytesPerFrame, true);
  header.setUint16(32, bytesPerFrame, true);
  header.setUint16(34, 16, true);
  mark(36, "data");
  header.setUint32(40, dataBytes, true);
  samples.forEach((sample, index) => {
    const offset = 44 + index * bytesPerFrame;
    header.setInt16(offset, typeof sample === "number" ? sample : sample[0], true);
    if (typeof sample !== "number") header.setInt16(offset + 2, sample[1], true);
  });
  return Array.from(new Uint8Array(bytes));
}

/** Delivers Grooviq events in one browser task. Tauri-owned events use the raw bridge. */
function emitMockEvents(page: Page, ...events: EventArgs[]): Promise<void> {
  return page.evaluate((events) => {
    const mock = (window as unknown as { __grooviqMock: { emitEvent: (...args: EventArgs) => void } }).__grooviqMock;
    for (const event of events) mock.emitEvent(...event);
  }, events);
}

export interface Mock {
  /** Every command the UI sent, in order. */
  calls: (cmd?: string) => Promise<{ cmd: string; args: Record<string, unknown> }[]>;
  view: () => Promise<{
    dirty: boolean;
    path: string | null;
    bpm: number;
    recording: boolean;
    notesRevision: number;
    generation: number;
    canUndo: boolean;
    canRedo: boolean;
    pattern: { steps: number; swing: number; cells: Record<string, (number | null)[]> };
    channels: { id: number; name: string; volume: number; mute: boolean; kind: string; preset: string | null; roll: boolean }[];
  }>;
  /** Register generated bytes, or pass null to mark this absolute path as undecodable. */
  registerAudio: (path: string, bytes: number[] | null) => Promise<void>;
  /** Generate and register a WAV, then drop it at CSS client coordinates. */
  dropAudio: (path: string, client: { x: number; y: number }, bytes?: number[]) => Promise<void>;
  holdAudioRead: (path: string) => Promise<void>;
  releaseAudioRead: (path: string) => Promise<void>;
  holdAudio: (path: string, phase?: "worker" | "publication") => Promise<void>;
  releaseAudio: (path: string) => Promise<void>;
  refuseAudio: (path: string) => Promise<void>;
  holdWaveform: (request: number) => Promise<void>;
  releaseWaveform: (request: number) => Promise<void>;
  emit: (...args: EventArgs) => Promise<void>;
  emitBatch: (...events: EventArgs[]) => Promise<void>;
  eval: <T>(fn: string) => Promise<T>;
}

/** Workspace selects its initial channel in a mount effect. A subsequent frame lets the
 * same effect flush finish installing keyboard shortcuts, including for an empty project. */
export async function workspaceReady(page: Page) {
  await expect(page.getByRole("region", { name: "Channel rack" })).toBeVisible();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __grooviqMock: { calls: { cmd: string }[] } }).__grooviqMock.calls.some((c) => c.cmd === "channel_select"),
  )).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

// Match the CI browser stand-ins, independently of the host running Playwright.
const browserPlatform = (browserName: string): NonNullable<MockSeed["platform"]> =>
  browserName === "chromium" ? "windows" : "macos";

/** The page with the mock shell loaded and every console error and page error collected. */
export const test = base.extend<{ seed: MockSeed; keepFrames: boolean; startupPage: Page; app: Page; mock: Mock; mockPage: Page }>({
  seed: [{}, { option: true }],
  // Direct IPC checks can use the same seed without mounting the UI.
  mockPage: async ({ page, seed, browserName }, use) => {
    await page.evaluate(installMockTauri, mockSeed({ platform: browserPlatform(browserName), ...seed }));
    await use(page);
  },
  // Retain WebGL frames (see webglProbe.ts). Off only where the shipping buffer lifetime is the subject.
  keepFrames: [true, { option: true }],
  // Startup tests control navigation so they can observe the shell before the rack mounts.
  startupPage: async ({ page, seed, keepFrames, browserName }, use) => {
    const consoleErrors: string[] = [];
    page.on("console", (m) => {
      // Headless Chromium's own GPU notes ("GPU stall due to ReadPixels" while it composites):
      // the app never reads pixels back.
      if (/GL Driver Message \(OpenGL, Performance/.test(m.text())) return;
      if (m.type() === "error" || m.type() === "warning") consoleErrors.push(`${m.type()}: ${m.text()}`);
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    if (keepFrames) await page.addInitScript(keepWebglFrames);
    await page.addInitScript(installMockTauri, mockSeed({ platform: browserPlatform(browserName), ...seed }));
    await use(page);
    expect(consoleErrors, "console errors and warnings").toEqual([]);
  },
  app: async ({ startupPage }, use) => {
    await startupPage.goto("/");
    await expect(startupPage.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await workspaceReady(startupPage);
    await use(startupPage);
  },
  mock: async ({ app }, use) => {
    const evalIn = <T>(fn: string) => app.evaluate(`(${fn})(window.__grooviqMock)`) as Promise<T>;
    const registerAudio: Mock["registerAudio"] = (path, bytes) => {
      if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path)) throw new Error("Use an absolute audio path");
      return evalIn(`(m) => { m.files.set(${JSON.stringify(path)}, ${JSON.stringify({ kind: "sample", wav: bytes })}); }`);
    };
    await use({
      registerAudio,
      dropAudio: async (path, client, bytes = generatedWav()) => {
        await registerAudio(path, bytes);
        await evalIn(`(m) => m.drag(${JSON.stringify([path])}, true, ${JSON.stringify(client)})`);
      },
      holdAudioRead: (path) => evalIn(`(m) => m.holdAudioRead(${JSON.stringify(path)})`),
      releaseAudioRead: (path) => evalIn(`(m) => m.releaseAudioRead(${JSON.stringify(path)})`),
      holdAudio: (path, phase = "worker") => evalIn(`(m) => m.holdAudio(${JSON.stringify(path)}, ${JSON.stringify(phase)})`),
      releaseAudio: (path) => evalIn(`(m) => m.releaseAudio(${JSON.stringify(path)})`),
      refuseAudio: (path) => evalIn(`(m) => m.refuseAudio(${JSON.stringify(path)})`),
      holdWaveform: (request) => evalIn(`(m) => m.holdWaveform(${JSON.stringify(request)})`),
      releaseWaveform: (request) => evalIn(`(m) => m.releaseWaveform(${JSON.stringify(request)})`),
      calls: async (cmd) => {
        const all = await evalIn<{ cmd: string; args: Record<string, unknown> }[]>("(m) => m.calls");
        return cmd ? all.filter((c) => c.cmd === cmd) : all;
      },
      view: () => evalIn("(m) => m.view()"),
      emit: (...args) => emitMockEvents(app, args),
      emitBatch: (...events) => emitMockEvents(app, ...events),
      eval: evalIn,
    });
  },
});

export { expect };

/** The step grid canvas. */
export const grid = (page: Page): Locator => page.getByLabel("Step grid");

/** With Notes open the rows can shrink and the editor separates adjacent rows.
 * Sample their rendered positions alongside the column width and pattern length. */
export async function gridCells(page: Page) {
  const { width, steps, windowWidth, rows } = await grid(page).evaluate(canvas => {
    const length = document.querySelector<HTMLInputElement>('.pattern-length input');
    if (!length) throw new Error("Missing pattern length");
    const rack = canvas.closest(".rack[data-density]");
    const origin = canvas.getBoundingClientRect().top;
    const rows = rack ? Array.from(rack.querySelectorAll(".channel-row"), row => {
      const box = row.getBoundingClientRect();
      return { top: box.top - origin, height: box.height };
    }) : [];
    return { width: canvas.clientWidth - 8, steps: length.valueAsNumber, windowWidth: innerWidth, rows };
  });
  const pitch = isCompactWindow(windowWidth) ? 31 : 40;
  const gap = steps > 1 ? 5 : 0;
  const edge = (step: number) => 4 + Math.round(step * (width + gap) / steps);
  return (row: number, step: number) => {
    const left = edge(step), right = edge(step + 1) - gap;
    const { top, height } = rows[row] ?? { top: 4 + row * pitch, height: pitch };
    const inset = height === 40 ? 4 : height === 10 ? 2 : 3;
    return { x: Math.floor((left + right) / 2), y: Math.floor(top + height / 2),
      left, right, top: top + inset, bottom: top + height - inset };
  };
}

/** Clicks a grid cell with the left (default) or right button. */
export async function clickCell(page: Page, row: number, step: number, button: "left" | "right" = "left") {
  const { x, y } = (await gridCells(page))(row, step);
  await grid(page).click({ position: { x, y }, button });
}

/** The position readout ("bar.beat.step"). */
export const position = (page: Page) => page.getByRole("timer", { name: "Position" });

/** RGBA at points (CSS pixels, relative to the element) of what the element shows on screen.
 * WebGL canvases are read through a screenshot. The app fixture's `keepWebglFrames` shim
 * retains buffers on Linux WebKit for canvases that do not request retention themselves. */
export async function pixelsAt(page: Page, el: Locator, points: { x: number; y: number }[]) {
  const png = (await el.screenshot({ scale: "css" })).toString("base64");
  return page.evaluate(
    async ({ png, points }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("no 2D context");
      ctx.drawImage(img, 0, 0);
      return points.map(({ x, y }) => Array.from(ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data));
    },
    { png, points },
  );
}

/** Distance between two colours (RGB, 0..441). */
export const colourDistance = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Brightness, 0..255. */
export const brightness = (c: number[]) => (c[0] + c[1] + c[2]) / 3;
