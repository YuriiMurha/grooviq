import { patternChip } from "./patternHelpers";
import type { Locator, Page } from "@playwright/test";
import type { ArrangementPage, AudioContent } from "../src/api/arrangement";
import { expect, generatedWav, project, soundsFor, test } from "./fixture";

const sourceRate = 44100;
const sourceFrames = 88200;
const audio: AudioContent = {
  type: "audio", asset: 4, sourceStart: 22050, sourceEnd: 66150,
  gain: 0.75, fadeIn: 441, fadeOut: 882, reverse: false,
};
const inspectorArrangement = {
  tracks: [{ id: 2, name: "Audio", color: 1, mute: false }],
  clips: [{ id: 5, track: 2, name: "Break", startTick: 960, muted: false, content: audio }],
  audioAssets: [{ id: 4, sourceRate, sourceFrames, sample: { path: "break.wav", file: "samples/break.wav" },
    originalTempo: 99.5, originalKey: { root: 1, scale: "minor" as const } }],
  loopRegion: null,
};

const inspectorSeed = {
  project: project(["Kick"], {}, {
    nextId: 6,
    arrangement: inspectorArrangement,
    arrangementMedia: { 4: generatedWav({ rate: sourceRate, samples: Array<number>(sourceFrames).fill(0) }) },
  }),
  files: soundsFor(["Kick"]),
  audioLog: [],
};

test.use({ seed: inspectorSeed });

const arrangement = (page: Page): Promise<ArrangementPage> => page.evaluate(() =>
  (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<ArrangementPage> } })
    .__TAURI_INTERNALS__.invoke("arrangement_view", { offset: 0, limit: 256 }));

test.afterEach(async ({ mock }) => {
  expect((await mock.calls()).filter(({ cmd, args }) =>
    cmd === "transport_play" || cmd === "synth_note" ||
    (["channel_note", "test_tone", "channel_preview"].includes(cmd) && args.on === true))).toEqual([]);
});

async function openPlaylist(app: Page) {
  await expect(patternChip(app)).toHaveAttribute("aria-busy", "false");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const pickClip = async (option: string) => {
    await playlist.getByRole("button", { name: /^Selected playlist clip:/ }).click();
    await playlist.getByRole("listbox", { name: "Selected playlist clip" })
      .getByRole("option", { name: option, exact: true }).click();
  };
  const inspector = playlist.getByRole("group", { name: "Audio clip inspector" });
  const select = () => pickClip("Break · Track 1 · 960 ticks");
  return { playlist, canvas, inspector, pickClip, select };
}

async function openInspector(app: Page) {
  const playlist = await openPlaylist(app);
  await playlist.select();
  return playlist;
}

const slider = (inspector: Locator, name: string) => inspector.getByRole("slider", { name, exact: true });

test("keeps the desktop Playlist steady during a cancellable import with the audio inspector open", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  const { playlist, canvas, inspector } = await openInspector(app);
  const selection = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
  const selectedClip = "Selected playlist clip: Break · Track 1 · 960 ticks";
  const footer = playlist.locator(".playlist-status");
  const status = footer.getByRole("status");
  const cancel = footer.getByRole("button", { name: "Cancel audio import" });
  const gain = slider(inspector, "Gain");
  await expect(inspector).toHaveAttribute("aria-disabled", "false");
  await expect(canvas).toBeInViewport({ ratio: 0.99 });
  await expect.poll(async () => (await mock.calls("plugin:event|listen")).filter(({ args }) =>
    args.event === "tauri://drag-leave").length).toBe(2);
  await app.evaluate(async () => { await document.fonts.ready; });
  const point = await canvas.boundingBox();
  if (!point) throw new Error("Missing Playlist canvas");
  const capture = async (phase: string) => {
    const geometry = await app.evaluate(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return Object.fromEntries([
        ".playlist-status", ".playlist", ".playlist-scroll", ".playlist-selection", ".playlist-audio-inspector",
        ".workspace-viewport", ".rack",
      ].map(selector => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`Missing layout element: ${selector}`);
        const { x, y, width, height } = element.getBoundingClientRect();
        return [selector, { x, y, width, height }];
      }));
    });
    await info.attach(`${phase} geometry`, { body: JSON.stringify(geometry), contentType: "application/json" });
    await app.screenshot({ path: info.outputPath(`${phase}.png`), scale: "css" });
    return geometry;
  };
  const ready = await capture("ready");
  const before = await arrangement(app);
  const incoming = "/qa/audio/Generated silence.wav";
  const bytes = generatedWav({ rate: 8000, samples: Array<number>(800).fill(0) });
  await mock.holdAudio(incoming);
  try {
    await mock.dropAudio(incoming, { x: point.x + 150, y: point.y + 32 }, bytes);
    await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
    await expect(playlist).toHaveAttribute("aria-busy", "true");
    await expect(inspector).toBeInViewport({ ratio: 0.99 });
    await expect(inspector).toHaveAttribute("aria-disabled", "true");
    await expect(selection).toHaveAccessibleName(selectedClip);
    await expect(gain).toBeInViewport({ ratio: 0.99 });
    await expect(status).toBeInViewport({ ratio: 0.99 });
    await expect(cancel).toBeInViewport({ ratio: 0.99 });
    const held = await capture("held");
    expect.soft(held, "the inspector and workspace stay in place while Cancel is visible").toEqual(ready);
    await cancel.click();
    await expect(cancel).toBeDisabled();
  } finally {
    await mock.releaseAudio(incoming);
  }
  await expect(playlist).toHaveAttribute("aria-busy", "false");
  await expect(cancel).toHaveCount(0);
  await expect(playlist.getByRole("alert")).toHaveCount(0);
  await expect(inspector).toHaveAttribute("aria-disabled", "false");
  await expect(selection).toHaveAccessibleName(selectedClip);
  await expect(selection).toBeEnabled();
  await inspector.getByRole("button", { name: "Reverse", exact: true }).click({ trial: true });
  expect(await arrangement(app)).toEqual(before);
  expect(await capture("cancelled")).toEqual(ready);
});

test.describe("audio inspector with 128 tracks", () => {
  const tracks = Array.from({ length: 128 }, (_, row) => ({
    id: row + 100, name: `Track ${row + 1}`, color: 1, mute: false,
  }));
  test.use({ deviceScaleFactor: 2, seed: {
    ...inspectorSeed,
    project: {
      ...inspectorSeed.project, nextId: 300, arrangement: {
        ...inspectorArrangement, tracks,
        clips: inspectorArrangement.clips.map(clip => ({ ...clip, track: tracks[0].id })),
      },
    },
  } });

  for (const viewport of [{ width: 1280, height: 800 }, { width: 900, height: 560 }]) {
    test(`keeps the timeline bounded with the audio inspector at ${viewport.width}×${viewport.height}`, async ({ app, mock }, info) => {
      await app.setViewportSize(viewport);
      const { playlist, canvas, inspector, pickClip, select } = await openPlaylist(app);
      const scrollport = playlist.locator(".playlist-scroll");
      const measure = () => canvas.evaluate(element => {
        const scrollport = element.closest(".playlist-scroll");
        const workspace = element.closest(".pattern-workspace-content")?.querySelector(".workspace-viewport");
        if (!(element instanceof HTMLCanvasElement) || !scrollport || !workspace) {
          throw new Error("Missing Playlist canvas or its layout containers");
        }
        return {
          width: scrollport.clientWidth, height: scrollport.clientHeight, scrollHeight: scrollport.scrollHeight,
          backingWidth: element.width, backingHeight: element.height, dpr: window.devicePixelRatio,
          workspaceHeight: workspace.clientHeight,
        };
      });
      const checkLayout = async (phase: string, minimumHeight: number) => {
        await expect.poll(async () => {
          const size = await measure();
          return size.backingWidth === Math.round(size.width * size.dpr) &&
            size.backingHeight === Math.round(size.height * size.dpr);
        }, { message: "canvas backing follows the visible scrollport at the browser DPR" }).toBe(true);
        const size = await measure();
        await info.attach(phase, { body: JSON.stringify(size), contentType: "application/json" });
        expect(size.height, "track rows must not set the visible timeline height").toBeLessThan(viewport.height);
        expect(size.height, "leave a visible timeline when the inspector opens").toBeGreaterThanOrEqual(minimumHeight);
        expect(size.scrollHeight - size.height, "the tracks must still overflow the scrollport").toBeGreaterThan(7000);
        expect(size.workspaceHeight, "leave room for the workspace below the Playlist").toBeGreaterThanOrEqual(64);
        await expect(canvas).toBeInViewport({ ratio: 0.99 });
        await expect(playlist.getByRole("group", { name: "Playlist seek ruler" })).toBeInViewport({ ratio: 0.99 });
        await expect(playlist.getByRole("group", { name: "Playlist loop ruler" })).toBeInViewport({ ratio: 0.99 });
        await expect(app.getByRole("region", { name: "Channel rack" })).toBeInViewport();
        return size;
      };

      const minimumHeight = viewport.height === 800 ? 128 : 64;
      await expect(inspector).toHaveCount(0);
      const closed = await checkLayout("inspector closed", minimumHeight);
      await select();
      await expect(inspector).toBeVisible();
      await checkLayout("inspector open", minimumHeight);
      await expect(inspector).toBeInViewport({ ratio: 0.99 });

      await scrollport.hover();
      await app.mouse.wheel(0, 7680);
      await expect.poll(() => scrollport.evaluate(element => element.scrollTop)).toBeGreaterThan(7000);
      await expect(playlist.getByText("Track 121", { exact: true })).toBeInViewport();
      await checkLayout("timeline scrolled", minimumHeight);

      const gain = slider(inspector, "Gain");
      const fadeIn = slider(inspector, "Fade in");
      await expect(gain).toBeInViewport({ ratio: 0.99 });
      await expect(fadeIn).toBeInViewport({ ratio: 0.99 });
      await gain.press("End");
      await gain.press("Enter");
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: 2 });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      expect(await mock.calls("arrangement_edit")).toHaveLength(1);
      await fadeIn.press("End");
      await fadeIn.press("Enter");
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: 2, fadeIn: 44100 });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      expect(await mock.calls("arrangement_edit")).toHaveLength(2);

      await pickClip("None");
      await expect(inspector).toHaveCount(0);
      const closedAgain = await checkLayout("inspector closed again", minimumHeight);
      expect(closedAgain.height).toBe(closed.height);
    });
  }
});

test("commits each audio setting once, with one undo, and keeps the settings on reopen", async ({ app, mock }) => {
  const { canvas, select, inspector } = await openInspector(app);
  await expect.poll(() => canvas.evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(128);
  const gain = inspector.getByRole("slider", { name: "Gain", exact: true });
  const fadeIn = inspector.getByRole("slider", { name: "Fade in", exact: true });
  const fadeOut = inspector.getByRole("slider", { name: "Fade out", exact: true });
  const reverse = inspector.getByRole("button", { name: "Reverse", exact: true });

  const commands = ["arrangement_edit", "arrangement_history", "project_edit", "project_save_as", "project_open"];
  const calls = async () => (await mock.calls()).filter(({ cmd }) => commands.includes(cmd)).map(({ cmd, args }) => {
    if (cmd === "arrangement_edit") {
      const { editsJson, ...stamp } = args;
      return { cmd, args: { ...stamp, edits: JSON.parse(String(editsJson)) as unknown } };
    }
    return { cmd, args };
  });
  const expected: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const currentContent = async () => (await arrangement(app)).clips[0]?.content;
  const stepHistory = async (undo: boolean, content: AudioContent) => {
    const { generation, revision } = await arrangement(app);
    await canvas.focus();
    await app.keyboard.press(undo ? "ControlOrMeta+z" : "ControlOrMeta+Shift+z");
    expected.push({ cmd: "arrangement_history", args: { generation, revision, undo } });
    await expect.poll(calls).toEqual(expected);
    await expect.poll(currentContent).toEqual(content);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
  };
  const edit = async (field: "gain" | "fadeIn" | "fadeOut" | "reverse", value: number | boolean, act: () => Promise<void>) => {
    const { generation, revision, clips: [clip] } = await arrangement(app);
    const next = { ...clip.content, [field]: value } as AudioContent;
    await act();
    expected.push({ cmd: "arrangement_edit", args: { generation, revision,
      edits: [{ kind: "resize", clip: 5, startTick: 960, content: next }] } });
    await expect.poll(calls).toEqual(expected);
    await expect.poll(currentContent).toEqual(next);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await stepHistory(true, clip.content as AudioContent);
    await stepHistory(false, next);
  };

  await edit("gain", 2, async () => {
    await gain.press("End");
    await expect(gain).toHaveValue("2");
    await gain.press("Enter");
  });
  await edit("fadeIn", 44100, async () => {
    const count = (await mock.calls("arrangement_edit")).length;
    await mock.eval('m => m.holdCommand("arrangement_edit")');
    try {
      await fadeIn.press("End");
      await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(count + 1);
      await expect(canvas).toHaveAttribute("aria-disabled", "true");
      await expect(fadeIn).toHaveValue("44100");
      await expect(fadeIn).toBeFocused();
    } finally {
      await mock.eval('m => m.releaseCommand("arrangement_edit")');
    }
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect(fadeIn).toBeFocused();
  });
  await edit("fadeOut", 0, async () => {
    await fadeOut.press("Home");
    await fadeOut.press("Tab");
  });
  await edit("reverse", true, () => reverse.click());

  await expect(inspector.getByText("1 s", { exact: true })).toBeVisible();
  await expect(inspector.getByText("2 beats · 0.5 bars", { exact: true })).toBeVisible();
  const tempo = app.getByRole("textbox", { name: "BPM" });
  const { generation, notesRevision } = await mock.view();
  await tempo.fill("137.1");
  await tempo.press("Enter");
  expected.push({ cmd: "project_edit", args: {
    generation, stamp: { generation, patternId: 0, revision: notesRevision }, edit: { kind: "setTempo", bpm: 137.1 },
  } });
  await expect.poll(calls).toEqual(expected);
  await expect(inspector.getByText("2.285 beats · 0.571 bars", { exact: true })).toBeVisible();
  await expect(inspector.getByText("1 s", { exact: true })).toBeVisible();

  const saved = await arrangement(app);
  const path = "/qa/projects/Inspected break.grooviq";
  await mock.eval(`m => m.queueDialog(${JSON.stringify(path)}, ${JSON.stringify(path)})`);
  await app.keyboard.press("ControlOrMeta+s");
  expected.push({ cmd: "project_save_as", args: { path } });
  await expect.poll(async () => (await mock.view()).path).toBe(path);
  await expect.poll(calls).toEqual(expected);

  await dragTowardsEnd(app, fadeOut);
  await app.keyboard.press("ControlOrMeta+o");
  await app.mouse.up();
  expected.push({ cmd: "project_open", args: { path } });
  await expect.poll(async () => (await mock.view()).generation).toBe(saved.generation + 1);
  await expect.poll(async () => (await arrangement(app)).clips).toEqual(saved.clips);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await select();
  await expect(gain).toHaveValue("2");
  await expect(fadeIn).toHaveValue("44100");
  await expect(fadeOut).toHaveValue("0");
  await expect(reverse).toHaveAttribute("aria-pressed", "true");
  expect(await calls()).toEqual(expected);
});

async function dragTowardsEnd(app: Page, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  if (!box) throw new Error("Missing clip slider");
  const fraction = await control.evaluate((input: HTMLInputElement) => input.valueAsNumber / Number(input.max));
  const y = box.y + box.height / 2;
  // Start inside the thumb even when the value is near the left stop.
  await app.mouse.move(box.x + 7 + (box.width - 14) * fraction, y);
  await app.mouse.down();
  await app.mouse.move(box.x + box.width * 0.75, y, { steps: 6 });
  return { right: box.x + box.width, y };
}

for (const [label, field, outside] of [
  ["Gain", "gain", true], ["Fade in", "fadeIn", false], ["Fade out", "fadeOut", true],
] as const) {
  test(`${label} previews a mouse drag and commits once on release ${outside ? "outside" : "inside"}`, async ({ app, mock }) => {
    const { inspector } = await openInspector(app);
    const control = slider(inspector, label);
    const { clips: [clip] } = await arrangement(app);
    if (clip.content.type !== "audio") throw new Error("Expected an audio clip");
    const edits = async () => (await mock.calls("arrangement_edit")).map(({ args }) => JSON.parse(String(args.editsJson)) as unknown);
    const { right, y } = await dragTowardsEnd(app, control);
    try {
      const preview = Number(await control.inputValue());
      expect(preview).toBeGreaterThan(clip.content[field]);
      if (field === "gain") await expect(control).toHaveAttribute("aria-valuetext", String(preview));
      expect(await edits()).toEqual([]);
      await app.mouse.move(right + (outside ? 15 : -1), y, { steps: 4 });
      await expect(control).toHaveValue(field === "gain" ? "2" : "44100");
      expect(await edits()).toEqual([]);
    } finally {
      await app.mouse.up();
    }
    await expect.poll(edits).toEqual([[
      { kind: "resize", clip: 5, startTick: 960, content: { ...clip.content, [field]: field === "gain" ? 2 : 44100 } },
    ]]);
  });
}

test("releasing fractional Gain leaves the next fade drag free to edit", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  const { right, y } = await dragTowardsEnd(app, gain);
  await app.mouse.move(right - 14, y);
  const preview = Number(await gain.inputValue());
  await app.mouse.up();
  expect(preview).toBeGreaterThan(1.5);
  expect(preview).toBeLessThan(2);
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(preview) });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");

  const fade = slider(inspector, "Fade in");
  await dragTowardsEnd(app, fade);
  const frames = Number(await fade.inputValue());
  await app.mouse.up();
  expect(frames).toBeGreaterThan(audio.fadeIn);
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ fadeIn: frames });
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});

test("dragging the same slider takes over an unsent arrow edit in one Undo step", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await gain.focus();
  await app.keyboard.down("ArrowRight");
  await expect(gain).toHaveValue("0.76");
  const { right, y } = await dragTowardsEnd(app, gain);
  try {
    await app.mouse.move(right + 12, y);
    await expect(gain).toHaveValue("2");
    expect(await mock.calls("arrangement_edit")).toEqual([]);
  } finally {
    await app.keyboard.up("ArrowRight");
    await app.mouse.up();
  }
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: 2 });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await canvas.press("ControlOrMeta+z");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: 0.75 });
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

for (const target of ["focused slider", "page"] as const) {
  test(`an arrow sent to the ${target} during a drag still saves the final gain on release`, async ({ app, mock }) => {
    const { inspector } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const { right, y } = await dragTowardsEnd(app, gain);
    let shown: number;
    try {
      const before = Number(await gain.inputValue());
      if (target === "focused slider") await gain.press("ArrowRight");
      else await app.keyboard.press("ArrowRight");
      await app.mouse.move(right - 14, y, { steps: 4 });
      shown = Number(await gain.inputValue());
      expect(shown).toBeGreaterThan(before + 0.01);
      expect(await mock.calls("arrangement_edit")).toEqual([]);
    } finally {
      await app.mouse.up();
    }
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(shown) });
    expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  });
}

async function releaseUnobserved(app: Page) {
  // Simulate the OS taking the release.
  await app.evaluate(() => window.addEventListener("pointerup", event => event.stopImmediatePropagation(),
    { capture: true, once: true }));
  await app.mouse.up();
}

for (const release of ["missed release", "normal release", "second press without an intervening move"] as const) {
  test(`an arrow takes over the displayed gain after a ${release}`, async ({ app, mock }) => {
    const { inspector, canvas } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const { right, y } = await dragTowardsEnd(app, gain);
    if (release === "second press without an intervening move") {
      await releaseUnobserved(app);
      // Start again without an intervening move. The previous drag must let go.
      await app.mouse.down();
      await app.mouse.move(right - 18, y);
    }
    const shown = Number(await gain.inputValue());
    expect(shown).toBeGreaterThan(audio.gain);
    if (release === "missed release") {
      await releaseUnobserved(app);
    } else {
      await app.mouse.up();
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(shown) });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    }
    await gain.press("ArrowRight");
    const next = Number((shown + 0.01).toFixed(2));
    await expect(gain).toHaveValue(String(next));
    if (release !== "missed release") await app.mouse.move(2, 2);
    await gain.press("Tab");
    if (release === "missed release") await app.mouse.move(2, 2);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(next) });
    await expect(gain).toHaveValue(String(next));
    expect(await mock.calls("arrangement_edit")).toHaveLength(release === "missed release" ? 1 : 2);
  });
}

test("an unobserved release outside the window cannot swallow the next keyboard edit", async ({ app, mock }) => {
  const { inspector } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await dragTowardsEnd(app, gain);
  await releaseUnobserved(app);
  await app.mouse.move(2, 2);
  await expect(gain).toHaveValue("0.75");
  await gain.press("ArrowRight");
  await gain.press("Tab");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.76) });
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

test("releasing the primary button first during a two-button drag keeps the edit", async ({ app, mock }) => {
  const { inspector } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await dragTowardsEnd(app, gain);
  const shown = Number(await gain.inputValue());
  await app.mouse.down({ button: "right" });
  await app.mouse.up();
  await app.mouse.up({ button: "right" });
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(shown) });
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

test("Control-click does not edit a clip slider", async ({ app, mock }) => {
  const { inspector } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await gain.click({ modifiers: ["Control"] });
  await gain.press("Tab");
  await expect(gain).toHaveValue("0.75");
  expect(await mock.calls("arrangement_edit")).toEqual([]);
});

test("changing the arrangement during a drag discards its preview", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  const { right, y } = await dragTowardsEnd(app, gain);
  try {
    expect(Number(await gain.inputValue())).toBeGreaterThan(audio.gain);
    await inspector.getByRole("button", { name: "Reverse" }).press("Enter");
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ reverse: true });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.mouse.move(right, y, { steps: 3 });
  } finally {
    await app.mouse.up();
  }
  await expect(gain).toHaveValue("0.75");
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

for (const interruption of ["Escape", "pointer cancel", "window blur", "dialog", "project replacement"] as const) {
  test(`${interruption} discards a held clip slider`, async ({ app, mock }) => {
    const { inspector } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const pointer = await gain.evaluateHandle(element => {
      const press = { id: -1 };
      element.addEventListener("pointerdown", event => { press.id = (event as PointerEvent).pointerId; }, { once: true });
      return press;
    });
    const { right, y } = await dragTowardsEnd(app, gain);
    try {
      expect(Number(await gain.inputValue())).toBeGreaterThan(audio.gain);
      if (interruption === "Escape") {
        await app.keyboard.press("Escape");
      } else if (interruption === "pointer cancel") {
        await gain.dispatchEvent("pointercancel", { pointerId: await pointer.evaluate(press => press.id) });
      } else if (interruption === "window blur") {
        await app.evaluate(() => window.dispatchEvent(new Event("blur")));
      } else if (interruption === "dialog") {
        await app.keyboard.press("ControlOrMeta+r");
        await expect(app.getByRole("dialog", { name: "Export WAV" })).toBeVisible();
      } else {
        await app.keyboard.press("ControlOrMeta+n");
        await expect(inspector).toHaveCount(0);
      }
      await app.mouse.move(right, y, { steps: 3 });
      if (interruption !== "project replacement") await expect(gain).toHaveValue("0.75");
    } finally {
      await app.mouse.up();
    }
    expect(await mock.calls("arrangement_edit")).toEqual([]);
  });
}

test("a held arrow continues to adjust after the shared pause", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await gain.focus();
  await app.keyboard.down("ArrowRight");
  try {
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("ArrowRight");
    expect(await gain.inputValue()).toBe("0.78");
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.78) });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.keyboard.down("ArrowRight");
    await expect(gain).toHaveValue("0.79");
  } finally {
    await app.keyboard.up("ArrowRight");
  }
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await canvas.press("ControlOrMeta+z");
  await expect(gain).toHaveValue("0.78");
  await canvas.press("ControlOrMeta+z");
  await expect(gain).toHaveValue("0.75");
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});

// Only explicit clock advances can trigger the slider's 300 ms pause.
async function freezeAdjustments(app: Page) {
  await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
}

test("a held arrow keeps its repeats when a save replies in the middle of the next press", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await gain.focus();
  await mock.eval('m => m.holdReply("arrangement_edit")');
  await freezeAdjustments(app);
  try {
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("ArrowRight");
    await app.clock.runFor(301);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.77) });
    const shown = await gain.evaluateHandle((input) => {
      const values: (string | null)[] = [];
      const observer = new MutationObserver(() => values.push(input.getAttribute("aria-valuetext")));
      observer.observe(input, { attributeFilter: ["aria-valuetext"] });
      return { stop: () => { observer.disconnect(); return values; } };
    });
    await app.keyboard.down("ArrowRight");
    await expect(gain).toHaveValue("0.78");
    await mock.eval('m => m.releaseReply("arrangement_edit")');
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.keyboard.down("ArrowRight");
    // The saved 0.77 never shows in between.
    expect(await shown.evaluate(({ stop }) => stop())).toEqual(["0.78", "0.79"]);
    await app.clock.runFor(301);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.79) });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.keyboard.down("ArrowRight");
  } finally {
    await app.keyboard.up("ArrowRight");
    await app.clock.resume();
    await mock.eval('m => m.releaseReply("arrangement_edit")');
  }
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.8) });
  expect(await mock.calls("arrangement_edit")).toHaveLength(3);
  for (const value of ["0.79", "0.77", "0.75"]) {
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await canvas.press("ControlOrMeta+z");
    await expect(gain).toHaveValue(value);
  }
});

for (const refused of [false, true]) {
  test(`a queued fade follows a ${refused ? "refused" : "saved"} gain on the same clip`, async ({ app, mock }) => {
    const { inspector, canvas, playlist } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const fade = slider(inspector, "Fade in");
    await mock.eval('m => m.holdCommand("arrangement_edit")');
    let frames: number;
    try {
      if (refused) await mock.eval('m => m.refuseWorkspaceNext("Gain refused")');
      await gain.press("ArrowRight");
      await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
      await expect(gain).toHaveValue("0.76");
      await expect(fade).toBeEnabled();
      await dragTowardsEnd(app, fade);
      frames = Number(await fade.inputValue());
      await app.mouse.up();
      expect(frames).toBeGreaterThan(audio.fadeIn);
      await expect(fade).toHaveValue(String(frames));
      await expect(gain).toHaveValue("0.76");
      expect(await mock.calls("arrangement_edit")).toHaveLength(1);
    } finally {
      await mock.eval('m => m.releaseCommand("arrangement_edit")');
    }
    const expected = refused ? audio.gain : Math.fround(0.76);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: expected, fadeIn: frames });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    expect(await mock.calls("arrangement_edit")).toHaveLength(2);
    if (refused) {
      await expect(playlist.getByRole("alert")).toContainText("Gain refused");
      await expect(gain).toHaveValue("0.75");
    } else {
      await canvas.press("ControlOrMeta+z");
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: expected, fadeIn: audio.fadeIn });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      await canvas.press("ControlOrMeta+z");
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toEqual(audio);
    }
  });
}

test("a fade drag stays live across the previous gain acknowledgement", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  const fade = slider(inspector, "Fade out");
  await mock.eval('m => m.holdReply("arrangement_edit")');
  await gain.press("ArrowRight");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.76) });
  const { right, y } = await dragTowardsEnd(app, fade);
  try {
    const before = Number(await fade.inputValue());
    expect(before).toBeGreaterThan(audio.fadeOut);
    await mock.eval('m => m.releaseReply("arrangement_edit")');
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect(fade).toHaveValue(String(before));
    await app.mouse.move(right, y, { steps: 3 });
    await expect(fade).toHaveValue("44100");
  } finally {
    await app.mouse.up();
  }
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.76), fadeOut: 44100 });
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});

test("a double click on fractional gain sends one edit", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const gain = slider(inspector, "Gain");
  await gain.scrollIntoViewIfNeeded();
  const box = (await gain.boundingBox())!;
  await app.mouse.dblclick(box.x + box.width - 22, box.y + box.height / 2);
  await gain.press("Tab");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).not.toMatchObject({ gain: audio.gain });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

test.describe("a queued adjustment belongs to its original clip", () => {
  const other = { ...inspectorArrangement.clips[0], id: 6, name: "Other", startTick: 5760 };
  test.use({ seed: { ...inspectorSeed, project: { ...inspectorSeed.project, nextId: 7,
    arrangement: { ...inspectorArrangement, clips: [...inspectorArrangement.clips, other] },
  } } });

  test("changing selection after the wait cannot redirect either edit", async ({ app, mock }) => {
    const { inspector, playlist, canvas, pickClip } = await openInspector(app);
    await mock.eval('m => m.holdCommand("arrangement_edit")');
    try {
      await slider(inspector, "Gain").press("End");
      await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
      await slider(inspector, "Fade in").press("Home");
      await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toBeDisabled();
    } finally {
      await mock.eval('m => m.releaseCommand("arrangement_edit")');
    }
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await pickClip("Other · Track 1 · 5760 ticks");
    await expect(slider(inspector, "Gain")).toHaveValue("0.75");
    await expect(slider(inspector, "Fade in")).toHaveValue("441");
    expect((await arrangement(app)).clips).toMatchObject([
      { id: 5, content: { gain: 2, fadeIn: 0 } }, { id: 6, content: audio },
    ]);
  });
});

for (const flow of ["save", "new", "open", "close"] as const) {
  test(`${flow} waits for the latest clip adjustments before saving`, async ({ app, mock }) => {
    const { inspector } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const fade = slider(inspector, "Fade in");
    const out = slider(inspector, "Fade out");
    const before = (await mock.view()).generation;
    const path = "/qa/projects/Adjusted clip.grooviq";
    await mock.eval(`m => m.queueDialog(${JSON.stringify(path)}, ${JSON.stringify(path)})`);
    // Close only prompts once the session is dirty. Keep the first reply pending
    // while the other adjustments and the Save from the prompt are requested.
    await mock.eval(flow === "close" ? 'm => m.holdReply("arrangement_edit")' : 'm => m.holdCommand("arrangement_edit")');
    try {
      await gain.press("ArrowRight");
      await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
      await fade.press("End");
      await fade.press("ArrowLeft");
      await out.press("Home");
      await expect(fade).toHaveValue("44099");
      await expect(out).toHaveValue("0");
      if (flow === "save") await app.keyboard.press("ControlOrMeta+s");
      else {
        if (flow === "close") {
          await expect.poll(async () => (await mock.view()).dirty).toBe(true);
          expect(await mock.eval("m => m.requestClose()")).toBe(true);
        } else await app.keyboard.press(flow === "new" ? "ControlOrMeta+n" : "ControlOrMeta+o");
        await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Save", exact: true }).click();
      }
      await expect.poll(async () => (await mock.calls("plugin:dialog|save")).length).toBe(1);
      expect(await mock.calls("project_save_as")).toHaveLength(0);
      expect(await mock.calls("arrangement_edit")).toHaveLength(1);
    } finally {
      await mock.eval(flow === "close" ? 'm => m.releaseReply("arrangement_edit")' : 'm => m.releaseCommand("arrangement_edit")');
    }
    await expect.poll(async () => (await mock.calls("project_save_as")).length).toBe(1);
    const commands = (await mock.calls()).filter(({ cmd }) => ["arrangement_edit", "project_save_as"].includes(cmd));
    expect(commands.map(({ cmd }) => cmd)).toEqual(["arrangement_edit", "arrangement_edit", "project_save_as"]);
    await expect.poll(() => mock.eval(`m => m.file(${JSON.stringify(path)})?.project.arrangement.clips[0].content`))
      .toMatchObject({ gain: Math.fround(0.76), fadeIn: 44099, fadeOut: 0 });
    if (flow === "close") await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    if (flow === "new" || flow === "open") {
      await expect.poll(async () => (await mock.view()).generation).toBe(before + 1);
      if (flow === "new") expect((await arrangement(app)).clips).toHaveLength(0);
    }
  });
}

test("Escape discards a keyboard draft before Tab can commit it", async ({ app, mock }) => {
  const { inspector } = await openInspector(app);
  const fadeIn = slider(inspector, "Fade in");
  await fadeIn.focus();
  await app.keyboard.down("End");
  await expect(fadeIn).toHaveValue("44100");
  await fadeIn.press("Escape");
  await app.keyboard.up("End");
  await fadeIn.press("Tab");
  await expect(fadeIn).toHaveValue("441");
  expect(await mock.calls("arrangement_edit")).toEqual([]);
});

test("the first slider step after global undo starts from the restored value", async ({ app, mock }) => {
  const { canvas, inspector } = await openInspector(app);
  const fadeIn = slider(inspector, "Fade in");
  await fadeIn.press("End");
  await fadeIn.press("Enter");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ fadeIn: 44100 });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
  await expect(fadeIn).toHaveValue("441");
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await expect(fadeIn).toBeFocused();
  await app.keyboard.press("ArrowRight");
  await expect(fadeIn).toHaveValue("442");
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ fadeIn: 442 });
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});

test("a pending project replacement discards the old draft and blocks new slider input", async ({ app, mock }) => {
  const { canvas, inspector } = await openInspector(app);
  const fadeIn = slider(inspector, "Fade in");
  const count = (await mock.calls("pattern_edit")).length;
  await mock.eval('m => m.holdCommand("pattern_edit")');
  try {
    await dragTowardsEnd(app, fadeIn);
    await app.keyboard.press("ControlOrMeta+n");
    await app.mouse.up();
    // Hold replacement in preflight, before it retires the old playlist.
    await expect.poll(async () => (await mock.calls("pattern_edit")).length).toBe(count + 1);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect(fadeIn).toHaveValue("441");
    await fadeIn.press("Home");
    await expect(fadeIn).toHaveValue("441");
    await fadeIn.press("Enter");
    expect(await mock.calls("arrangement_edit")).toEqual([]);
  } finally {
    await mock.eval('m => m.releaseCommand("pattern_edit")');
  }
  await expect(inspector).toHaveCount(0);
  expect(await mock.calls("arrangement_edit")).toEqual([]);
});

test("opening a modal discards the slider draft on focus transfer", async ({ app, mock }) => {
  const { inspector } = await openInspector(app);
  const fadeIn = slider(inspector, "Fade in");
  await dragTowardsEnd(app, fadeIn);
  await app.keyboard.press("ControlOrMeta+r");
  await app.mouse.up();
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await expect(dialog).toBeVisible();
  await expect(fadeIn).not.toBeFocused();
  await expect(fadeIn).toHaveValue("441");
  expect(await mock.calls("arrangement_edit")).toEqual([]);
});

for (const input of ["key", "mouse", "Save"] as const) {
  test(`${input === "Save" ? "Save" : "a " + input + " release"} during the second slider save keeps the last step`, async ({ app, mock }) => {
    const { inspector, canvas } = await openInspector(app);
    const gain = slider(inspector, "Gain");
    const fade = slider(inspector, "Fade out");
    await gain.focus();
    await mock.eval('m => m.holdReply("arrangement_edit")');
    await freezeAdjustments(app);
    const path = "/qa/projects/Slider.grooviq";
    let frames = audio.fadeOut;
    try {
      await app.keyboard.down("ArrowRight");
      await app.keyboard.down("ArrowRight");
      await app.clock.runFor(301);
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.77) });
      await app.keyboard.down("ArrowRight");
      await app.clock.runFor(301);
      if (input !== "mouse") {
        await app.keyboard.down("ArrowRight");
        await expect(gain).toHaveValue("0.79");
      } else {
        await app.keyboard.up("ArrowRight");
        await dragTowardsEnd(app, fade);
        frames = Number(await fade.inputValue());
        expect(frames).toBeGreaterThan(audio.fadeOut);
      }
      await mock.eval('m => { m.releaseReply("arrangement_edit"); m.holdReply("arrangement_edit"); }');
      await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ gain: Math.fround(0.78) });
      if (input === "Save") {
        await mock.eval(`m => m.queueDialog(${JSON.stringify(path)})`);
        await app.keyboard.press("ControlOrMeta+s");
        await expect.poll(async () => (await mock.calls("plugin:dialog|save")).length).toBe(1);
        await app.keyboard.down("ArrowRight");
        expect(await mock.calls("project_save_as")).toHaveLength(0);
      } else if (input === "key") await app.keyboard.up("ArrowRight");
      else await app.mouse.up();
      expect(await mock.calls("arrangement_edit")).toHaveLength(2);
    } finally {
      if (input === "Save") await app.keyboard.up("ArrowRight");
      await mock.eval('m => m.releaseReply("arrangement_edit")');
      await app.clock.resume();
    }
    if (input === "Save") {
      await expect.poll(() => mock.eval(`m => m.file(${JSON.stringify(path)})?.project.arrangement.clips[0].content.gain`)).toBe(Math.fround(0.79));
    }
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({
      gain: Math.fround(input === "mouse" ? 0.78 : 0.79), fadeOut: frames,
    });
    expect(await mock.calls("arrangement_edit")).toHaveLength(3);
    for (const value of ["0.78", "0.77", "0.75"]) {
      await canvas.press("ControlOrMeta+z");
      await expect(gain).toHaveValue(value);
      await expect(fade).toHaveValue(String(audio.fadeOut));
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    }
  });
}

test("a refusal retires the held third slider before showing a shortened clip", async ({ app, mock }) => {
  const { inspector, canvas } = await openInspector(app);
  const out = slider(inspector, "Fade out");
  await mock.eval('m => { m.refuseWorkspaceNext("Gain refused"); m.holdReply("arrangement_edit"); }');
  await slider(inspector, "Gain").press("ArrowRight");
  await expect.poll(() => mock.eval('m => m.workspaceTrace().some(e => e.command === "arrangement_edit" && e.status === "refused")')).toBe(true);
  await slider(inspector, "Fade in").press("End");
  await out.focus();
  await freezeAdjustments(app);
  try {
    for (let i = 0; i < 18; i++) await app.keyboard.down("ArrowRight");
    await expect(out).toHaveValue("900");
    const observed = await out.evaluateHandle((input: HTMLInputElement) => {
      const shown: (string | null)[] = [];
      const observer = new MutationObserver(() => {
        if (input.max === "60") shown.push(input.getAttribute("aria-valuetext"));
      });
      observer.observe(input, { attributeFilter: ["max", "aria-valuetext"] });
      return () => { observer.disconnect(); return shown; };
    });
    await mock.eval(`m => {
      Object.assign(m.state.project.arrangement.clips[0].content, { sourceEnd: 22110, fadeIn: 0, fadeOut: 0 });
      m.releaseReply("arrangement_edit"); m.holdReply("arrangement_edit");
    }`);
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ fadeIn: 60, fadeOut: 0 });
    await expect(out).toHaveValue("0");
    await mock.eval('m => m.releaseReply("arrangement_edit")');
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect(out).toHaveValue("0");
    expect(await observed.evaluate(stop => [...new Set(stop())])).toEqual(["0 ms"]);
  } finally {
    await app.keyboard.up("ArrowRight");
    await mock.eval('m => m.releaseReply("arrangement_edit")');
    await app.clock.resume();
  }
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});
