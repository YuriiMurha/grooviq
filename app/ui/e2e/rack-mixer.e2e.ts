import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MixerEdit, MixerSnapshot } from "../src/api/mixer";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { expect, grid, project, soundsFor, test, workspaceReady } from "./fixture";
import { openPatterns } from "./patternHelpers";

const names = ["Kick", "Kick copy", "Snare", "Hat", "Clap", "Percussion", "Bass"];
const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
const params = JSON.parse(readFileSync(new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8")).saturation.Init as number[];
const insert = { id: 1, device: "saturation", params, preset: null, seed: "3", bypass: false };
const tracks = Array.from({ length: 19 }, (_, i) => ({
  ...master, id: 101 + i, name: ["Kick bus", "Drums", "Hats", "Claps", "Percussion"][i] ?? (i === 18 ? "Bass bus" : `Bus ${i + 1}`),
  output: 0, inserts: i ? [] : [insert],
}));
const mix: MixerSnapshot["mixer"] = {
  tracks: [master, ...tracks], mode: "routed", sends: [], sidechains: [],
  sources: [101, 101, 102, 103, 104, 105, 119].map((destination, i) => ({ source: { channel: i + 1 }, destination })),
  nextTrackId: 120, nextInsertId: 2, nextSendId: 1,
};
function seed(mixer = mix) {
  return { audioLog: [], files: soundsFor(names), project: project(names, {
    1: [0, 3, 6, 8, 11], 2: [7, 15], 3: [4, 12], 4: [0, 2, 4, 6, 8, 10, 12, 14],
    5: [4, 12], 6: [3, 7, 10, 15], 7: [0, 6, 10],
  }, { name: "After Hours", bpm: 116, mixer }) };
}

type Shell = Window & {
  __TAURI_INTERNALS__: { invoke(cmd: string, args?: Record<string, unknown>, options?: unknown): Promise<unknown> };
  __grooviqMock: {
    calls: { cmd: string; args: Record<string, unknown>; at: number }[];
    state: { generation: number; project: { mixer: MixerSnapshot["mixer"] } };
  };
  releaseMixer: () => void;
};

// Only the native Mixer requests need a substitute. Keep the real rack, host, inserts and queue.
async function install(page: Page, generation: number, mixer = mix, waitForRead = false) {
  const snapshot: MixerSnapshot = {
    generation, revision: 1, mixer, effects: ["saturation"], unsupported: {}, routeInputs: null,
    sources: names.map((name, i) => ({ name, source: { channel: i + 1 }, instrument: "sampler" })),
  };
  await page.evaluate(({ state, waitForRead }) => {
    const w = window as unknown as Shell;
    const shell = w.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    const held = new Promise<void>(resolve => { w.releaseMixer = resolve; });
    shell.invoke = async (cmd, args = {}, options) => {
      if (!cmd.startsWith("mixer_")) return invoke(cmd, args, options);
      if (cmd === "mixer_meter" || cmd === "mixer_insert_meter") return null;
      w.__grooviqMock.calls.push({ cmd, args: structuredClone(args), at: performance.now() });
      if (cmd === "mixer_view") {
        const { generation, project } = w.__grooviqMock.state;
        const snapshot = generation === state.generation ? state : { ...state, generation, mixer: project.mixer };
        if (waitForRead) await held;
        return structuredClone(snapshot);
      }
      if (cmd === "mixer_insert_detail") {
        const slot = state.mixer.tracks.find(track => track.id === args.track)?.inserts.find(slot => slot.id === args.insert);
        if (!slot) throw new Error("Missing insert");
        return { status: "applied", detail: { ...args, effectId: slot.device, params: slot.params, active: !slot.bypass,
          preset: slot.preset, factoryPresets: ["Init"] } };
      }
      if (cmd !== "mixer_edit") throw new Error("Unexpected mixer command");
      const edit = JSON.parse(String(args.requestJson)).edit as MixerEdit;
      if (edit.kind !== "setTrackMute" || edit.track !== 101) throw new Error("Unexpected edit");
      await held;
      state = { ...state, revision: state.revision + 1, mixer: { ...state.mixer,
        tracks: state.mixer.tracks.map(track => track.id === edit.track ? { ...track, mute: edit.mute } : track) } };
      return { status: "applied", state, changed: true, message: null, createdIds: [] };
    };
  }, { state: snapshot, waitForRead });
}

const route = (page: Page, name: string) => page.getByRole("group", { name, exact: true })
  .getByRole("button", { name: /^Open (Mixer track \d+|Master) for / });
const panel = (page: Page) => page.getByRole("region", { name: "Mixer", exact: true });
const selected = (page: Page, name: string) => panel(page).getByRole("button", { name, pressed: true, exact: true });
const release = (page: Page) => page.evaluate(() => (window as unknown as Shell).releaseMixer());
test.use({ seed: seed(), reducedMotion: "reduce" });

test("repeated requests reveal the same distant strip and F9 returns to the last opener", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  await install(app, (await mock.view()).generation);
  const bass = route(app, "Bass");
  await app.getByRole("button", { name: /^Bass Bass/ }).press("F7");
  await expect(app.getByLabel("Piano roll notes")).toBeVisible();
  await expect(route(app, "Kick")).toBeHidden();
  await bass.click();
  await expect(app.getByLabel("Piano roll notes")).toBeHidden();
  const far = selected(app, "Bass bus");
  await expect(far).toBeInViewport({ ratio: 1 });
  const scroller = panel(app).getByRole("group", { name: /Mixer tracks/ });
  await scroller.evaluate(el => { el.scrollLeft = 0; });
  await expect(far).not.toBeInViewport();
  await bass.press("Enter");
  await expect(far).toBeInViewport({ ratio: 1 });
  await route(app, "Kick").click();
  await expect(selected(app, "Kick bus")).toBeInViewport({ ratio: 1 });
  const copy = route(app, "Kick copy");
  await copy.press("Enter");
  await expect(selected(app, "Kick bus")).toBeInViewport({ ratio: 1 });
  await expect(app.getByRole("button", { name: /^Kick copy Kick/ })).toHaveAttribute("aria-current", "true");
  await app.keyboard.down("z");
  try {
    await expect.poll(() => mock.eval("m => m.live()")).toEqual(["2:48"]);
  } finally { await app.keyboard.up("z"); }
  await expect.poll(() => mock.eval("m => m.live()")).toEqual([]);
  await app.keyboard.press("F9");
  await expect(copy).toBeFocused();
  await expect(panel(app)).toBeHidden();
  expect(await mock.calls("mixer_edit")).toHaveLength(0);
  expect(await mock.calls("mixer_view")).toHaveLength(1);
});

test.describe("a scrolling rack", () => {
  const many = [...names, ...Array.from({ length: 14 }, (_, i) => `Part ${i + 1}`)];
  test.use({ viewport: { width: 900, height: 560 }, seed: {
    project: project(many, {}, { mixer: mix }), files: soundsFor(many), audioLog: [],
  } });
  test("F9 brings the last route button back into view before returning the keyboard", async ({ app, mock }) => {
    await install(app, (await mock.view()).generation);
    const opener = route(app, "Kick");
    await opener.click();
    await expect(selected(app, "Kick bus")).toBeVisible();
    await app.locator(".panel-rack").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(opener).not.toBeInViewport();
    await app.keyboard.press("F9");
    await expect(opener).toBeFocused();
    await expect(opener).toBeInViewport({ ratio: 1 });
  });
});

test("an open Mixer follows the replacement project when it reuses channel and track IDs", async ({ app, mock }) => {
  const before = (await mock.view()).generation;
  await install(app, before);
  await route(app, "Bass").click();
  await expect(selected(app, "Bass bus")).toBeInViewport({ ratio: 1 });
  const other = project(names, {}, { name: "Other", mixer: { ...mix, sources: mix.sources.map(s =>
    s.source.channel === 7 ? { ...s, destination: 102 } : s) } });
  await mock.eval(`m => {
    m.files.set('/qa/other.grooviq', { kind: 'project', project: ${JSON.stringify(other)} });
    m.queueDialog('/qa/other.grooviq');
  }`);
  await app.keyboard.press("ControlOrMeta+o");
  await expect.poll(async () => (await mock.view()).generation).toBeGreaterThan(before);
  await expect(route(app, "Bass")).toHaveAccessibleName("Open Mixer track 2 for Bass");
  await expect(selected(app, "Drums")).toBeInViewport({ ratio: 1 });
  expect(await mock.calls("mixer_edit")).toHaveLength(0);
});

for (const command of ["project_save_as", "pattern_edit"] as const) {
  test(`the open Mixer follows a route while ${command} is pending`, async ({ app, mock }) => {
    await install(app, (await mock.view()).generation);
    await route(app, "Kick").click();
    await expect(selected(app, "Kick bus")).toBeVisible();
    await mock.eval(`m => m.holdCommand('${command}')`);
    try {
      if (command === "project_save_as") {
        await mock.eval("m => m.queueDialog('/qa/mixer.grooviq')");
        await app.keyboard.press("ControlOrMeta+s");
      } else {
        await (await openPatterns(app)).getByRole("button", { name: "New", exact: true }).click();
      }
      await expect.poll(() => mock.calls(command)).toHaveLength(1);
      await route(app, "Snare").click();
      await expect(selected(app, "Drums")).toBeInViewport({ ratio: 1 });
      await expect(app.getByRole("button", { name: /^Snare Snare/ })).toHaveAttribute("aria-current", "true");
      expect(await mock.calls("mixer_edit")).toHaveLength(0);
    } finally { await mock.eval(`m => m.releaseCommand('${command}')`); }
  });
}

test("an insert and a pending command do not pin selection or reopen an earlier track", async ({ app, mock }) => {
  await install(app, (await mock.view()).generation);
  await route(app, "Kick").click();
  const mixer = panel(app);
  await mixer.getByRole("button", { name: "Open Saturation", exact: true }).press("Enter");
  const editor = mixer.getByRole("region", { name: "Saturation", exact: true });
  await expect(editor).toBeVisible();
  const mute = mixer.getByRole("button", { name: "Mute Kick bus", exact: true });
  await mute.press("Enter");
  try {
    await expect.poll(() => mock.calls("mixer_edit")).toHaveLength(1);
    await route(app, "Snare").click();
    await expect(selected(app, "Drums")).toBeInViewport({ ratio: 1 });
    await expect(editor).toBeHidden();
    await mixer.getByRole("button", { name: "Hats", exact: true }).click();
    await expect(selected(app, "Hats")).toBeVisible();
  } finally { await release(app); }
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect(mute).toBeEnabled();
  await expect(selected(app, "Hats")).toBeInViewport({ ratio: 1 });
  await expect(editor).toBeHidden();
  expect(await mock.calls("mixer_view")).toHaveLength(1);
  expect(await mock.calls("mixer_edit")).toHaveLength(1);
});

for (const removed of [false, true]) test(removed ? "a removed track cannot redirect a pending request to its old strip number"
  : "the last request made while opening the mixer wins", async ({ app, mock }) => {
  // The pending snapshot has a new strip at position 19 after the old destination went away.
  const newer = { ...mix, nextTrackId: 121, sources: mix.sources.filter(s => s.destination !== 119),
    tracks: mix.tracks.map(track => track.id === 119 ? { ...track, id: 120, name: "Replacement" } : track) };
  await install(app, (await mock.view()).generation, removed ? newer : mix, true);
  await route(app, "Kick").click();
  try {
    await expect.poll(() => mock.calls("mixer_view")).toHaveLength(1);
    await route(app, "Bass").click();
  } finally { await release(app); }
  const expected = removed ? "Kick bus" : "Bass bus";
  await expect(selected(app, expected)).toBeInViewport({ ratio: 1 });
  await expect(panel(app).getByRole("heading", { name: expected, exact: true })).toBeVisible();
  expect(await mock.calls("mixer_edit")).toHaveLength(0);
});

test("the column expands only for direct routes and never moves the steps", async ({ app, mock }, info) => {
  const box = () => route(app, "Kick").boundingBox();
  const start = () => grid(app).evaluate(element => element.getBoundingClientRect().left);
  const initial = await box();
  const left = await start();
  expect(initial?.width).toBe(28);
  await route(app, "Snare").hover();
  expect(await box()).toEqual(initial);
  const direct = { ...mix, sources: mix.sources.filter(s => s.source.channel !== 2) };
  await mock.eval(`m => { m.state.project.mixer = ${JSON.stringify(direct)}; }`);
  await app.getByRole("button", { name: "Mute Hat", exact: true }).click();
  const button = route(app, "Kick copy");
  await expect(button).toHaveAccessibleName("Open Master for Kick copy");
  expect((await box())?.width).toBe(56);
  expect((await button.boundingBox())?.width).toBe(56);
  expect(await start()).toBe(left);
  await button.focus();
  await app.screenshot({ path: info.outputPath("direct.png"), scale: "css" });
  await install(app, (await mock.view()).generation, direct);
  await app.getByRole("button", { name: "Notes for Kick", exact: true }).click();
  const notes = app.getByRole("region", { name: "Piano roll", exact: true });
  await expect(notes).toBeVisible();
  const [opener, roll] = await Promise.all([button.boundingBox(), notes.boundingBox()]);
  if (!opener || !roll) throw new Error("The next route and Notes must both be visible");
  expect(opener.y).toBeGreaterThanOrEqual(roll.y + roll.height);
  await button.click();
  await expect(notes).toBeHidden();
  await expect(app.getByRole("button", { name: /^Kick copy Kick/ })).toHaveAttribute("aria-current", "true");
  await expect(selected(app, "Master")).toBeInViewport({ ratio: 1 });
  await app.keyboard.press("F9");
  await expect(button).toBeFocused();
});

for (const theme of ["riso", "taste", "slate-system"]) test(`${theme} routes have full hit areas beside a stable step grid`, async ({ app, mock }, info) => {
  if (theme !== "riso") {
    await app.evaluate(({ key, theme }) => localStorage.setItem(key, theme), { key: THEME_PREFERENCE_KEY, theme });
    await app.reload();
    await workspaceReady(app);
  }
  await app.evaluate(() => document.fonts.ready.then(() => true));
  await install(app, (await mock.view()).generation);
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    const kick = route(app, "Kick");
    await kick.focus();
    await expect(kick).toBeInViewport({ ratio: 1 });
    await expect(route(app, "Bass")).toHaveAccessibleName("Open Mixer track 19 for Bass");
    const boxes = await app.getByRole("button", { name: /^Open Mixer track \d+ for / }).evaluateAll(buttons =>
      buttons.map(button => {
        const { x, width, height } = button.getBoundingClientRect();
        return [x, width, height, button.scrollWidth <= button.clientWidth];
      }));
    expect(boxes).toHaveLength(names.length);
    expect(new Set(boxes.map(([x]) => x)).size).toBe(1);
    for (const [, w, h, fits] of boxes) {
      expect(w).toBeGreaterThanOrEqual(24);
      expect(h).toBeGreaterThanOrEqual(24);
      expect(fits).toBe(true);
    }
    await kick.press("Enter");
    await expect(selected(app, "Kick bus")).toBeInViewport({ ratio: 1 });
    await app.mouse.move(width - 1, height - 1);
    if (width > 640) await app.screenshot({ path: info.outputPath(`${theme}-${width}.png`), scale: "css" });
    await app.keyboard.press("F9");
    await expect(kick).toBeFocused();
  }
});
