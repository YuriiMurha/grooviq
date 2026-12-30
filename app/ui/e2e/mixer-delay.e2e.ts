import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { DelayReply } from "../src/api/generated/contract";
import type { MixerEdit, MixerSnapshot } from "../src/api/mixer";
import { clickCell, expect, project, soundsFor, test } from "./fixture";
import { nextFrame } from "./rollHelpers";
import { PROD_URL } from "./ports";

const capture = JSON.parse(readFileSync(new URL("../../../tests/fixtures/mixer-delay.json", import.meta.url), "utf8")) as DelayReply[];
const presets = JSON.parse(readFileSync(new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8")).saturation;
type Shell = Window & {
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { view: () => { generation: number }; emit: (name: string, payload: unknown) => void };
  delays: { reads: number[]; release?: () => void; acceptStep?: () => void };
};

async function install(page: Page, hold: boolean) {
  await page.evaluate(({ capture, presets, hold }) => {
    const win = window as unknown as Shell;
    const shell = win.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    win.delays = { reads: [] };
    const generation = win.__grooviqMock.view().generation;
    let step = 0, revision = 0;
    const snapshot = (): MixerSnapshot => ({
      generation, revision, effects: ["saturation"], sources: [], unsupported: {},
      routeInputs: [{ track: 0, from: [1, 2] }, { track: 1, from: [] }, { track: 2, from: [] }],
      mixer: {
        mode: "routed", sends: [], sidechains: [], sources: [], nextTrackId: 3, nextInsertId: step ? 2 : 1, nextSendId: 1,
        tracks: ["Master", "808", "Vox"].map((name, id) => ({
          name, id, output: id ? 0 : null, level: { db: 0 }, pan: 0, mute: false, solo: false,
          inserts: id === 1 && (step === 1 || step === 2)
            ? [{ id: 1, device: "saturation", params: presets.Init, seed: "0", preset: null, bypass: step === 2 }] : [],
        })),
      },
    });
    shell.invoke = async (cmd, args = {}, options) => {
      if (cmd === "project_edit" && hold) {
        const reply = await invoke(cmd, args, options);
        await new Promise<void>(resolve => { win.delays.acceptStep = resolve; });
        revision++;
        return reply;
      }
      if (cmd === "mixer_view") return snapshot();
      if (cmd === "mixer_fader_live" || cmd === "mixer_meter" || cmd === "mixer_insert_meter") return null;
      if (cmd === "mixer_delay") {
        const at = step;
        win.delays.reads.push(at);
        if (hold && at > 0) await new Promise<void>(resolve => { win.delays.release = resolve; });
        return { ...capture[at], generation };
      }
      if (cmd === "mixer_insert_detail" && args.track === 1 && args.insert === 1 && args.revision === snapshot().revision) {
        return { status: "applied", detail: { ...args, active: step === 1, params: presets.Init, effectId: "saturation",
          preset: null, factoryPresets: Object.keys(presets) } };
      }
      if (cmd !== "mixer_edit") return invoke(cmd, args, options);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const edit = request.edit;
      if (request.generation !== generation || request.revision !== snapshot().revision || !("track" in edit) || edit.track !== 1 ||
        !(step === 0 && edit.kind === "addInsert" && edit.effectId === "saturation" ||
          step === 1 && edit.kind === "setInsertBypass" && edit.insert === 1 && edit.bypass ||
          step === 2 && edit.kind === "removeInsert" && edit.insert === 1)) throw new Error("Unexpected mixer edit");
      step++;
      revision++;
      return { status: "applied", changed: true, state: snapshot(), message: null,
        createdIds: step === 1 ? [{ kind: "insert", id: 1 }] : [] };
    };
  }, { capture, presets, hold });
  await page.getByRole("button", { name: "Mixer", exact: true }).click();
  await page.getByRole("button", { name: "808", exact: true }).click();
}

const add = async (page: Page) => {
  await page.getByRole("button", { name: /^Insert chain:/ }).click();
  await page.getByRole("option", { name: "Saturation" }).click();
};
const geometry = (page: Page) => page.locator(".mx-strip.master").evaluate(strip => {
  const panel = strip.closest(".mx")!.getBoundingClientRect();
  return [strip, ...strip.querySelectorAll(".mx-pick, .mx-tools, .mx-bank, .mx-db, .mx-pan, .mx-out, .mx-out > span")].map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x - panel.x, y - panel.y, width, height];
  });
});
const delay = (page: Page) => page.getByRole("button", { name: "Delay of the mix: 1.0 ms" });

test.use({ baseURL: PROD_URL, seed: { project: project(["808", "Vox"]), files: soundsFor(["808", "Vox"]) } });

test("Master keeps its geometry while the delay opens the deciding effect, survives bypass and clears on removal", async ({ app }, info) => {
  await install(app, false);
  await expect(delay(app)).toHaveCount(0);
  const before = await geometry(app);
  await add(app);
  await expect(delay(app)).toBeVisible();
  expect(await geometry(app)).toEqual(before);
  await app.getByRole("button", { name: "Vox", exact: true }).click();
  for (const [width, theme] of [[1280, "riso"], [1280, "slate-system"], [450, "riso"]] as const) {
    await app.setViewportSize({ width, height: 900 });
    await app.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await delay(app).click();
    const menu = app.getByRole("menu", { name: /Delay of the mix/ });
    await expect(menu.getByText("Delay of the mix · 1.0 ms")).toBeVisible();
    await expect(menu.getByText("The other tracks wait for 808.")).toBeVisible();
    await expect(menu).toHaveAccessibleDescription("The other tracks wait for 808.");
    await expect(menu.getByRole("menuitem", { name: /808 · Saturation/ })).toBeFocused();
    await expect(menu).toBeInViewport({ ratio: 0.99 });
    await app.screenshot({ path: info.outputPath(theme + "-" + width + ".png") });
    await app.keyboard.press("Escape");
    await expect(delay(app)).toBeFocused();
  }
  await app.setViewportSize({ width: 1280, height: 800 });
  await delay(app).click();
  await app.getByRole("menuitem", { name: /808 · Saturation/ }).click();
  await expect(app.getByRole("button", { name: "808", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(app.getByRole("region", { name: "Saturation", exact: true }).getByRole("slider", { name: "Drive" })).toBeVisible();
  await app.getByRole("button", { name: "Close insert editor" }).click();
  await app.getByRole("switch", { name: "On", exact: true }).click();
  await delay(app).press("Enter");
  await expect(app.getByRole("menuitem", { name: /808 · Saturation \(bypassed\)/ })).toBeVisible();
  await app.keyboard.press("Escape");
  await app.getByRole("button", { name: "Remove Saturation" }).click();
  await expect(delay(app)).toHaveCount(0);
  await expect.poll(() => geometry(app)).toEqual(before);
});

test("a late delay never surfaces after newer edits, with only the final read queued", async ({ app }) => {
  await install(app, true);
  const reads = () => app.evaluate(() => (window as unknown as Shell).delays.reads);
  const release = () => app.evaluate(() => (window as unknown as Shell).delays.release!());
  await add(app);
  await expect.poll(reads).toEqual([0, 1]);
  await app.getByRole("switch", { name: "On", exact: true }).click();
  await app.getByRole("button", { name: "Remove Saturation" }).click();
  await expect(app.getByRole("button", { name: "Open Saturation" })).toHaveCount(0);
  expect(await reads()).toEqual([0, 1]);
  await release();
  await expect.poll(reads).toEqual([0, 1, 3]);
  await expect(delay(app)).toHaveCount(0);
  await release();
  await expect(delay(app)).toHaveCount(0);
});

test("switching outputs at the same rate waits for the fader gesture to end", async ({ app }) => {
  await install(app, false);
  await add(app);
  await expect(delay(app)).toBeVisible();
  const reads = () => app.evaluate(() => (window as unknown as Shell).delays.reads);
  const fader = app.getByRole("slider", { name: "Master level" });
  await fader.hover();
  const box = (await fader.boundingBox())!;
  await app.mouse.down();
  await app.mouse.move(box.x + box.width / 2, box.y + box.height * 0.75, { steps: 4 });
  await expect(fader).not.toHaveAttribute("aria-valuenow", "0");
  await app.evaluate(() => {
    const { __TAURI_INTERNALS__: shell, __grooviqMock: mock } = window as unknown as Shell;
    const invoke = shell.invoke.bind(shell);
    shell.invoke = async (cmd, ...args) => cmd === "audio_outputs"
      ? [{ id: "null-2", name: "Second silent output", kind: "headphones", isDefault: true, current: true, sampleRate: 48000 }]
      : invoke(cmd, ...args);
    mock.emit("audio-event", { id: 100, kind: "switched", message: "Output changed." });
  });
  await expect(app.getByText("Second silent output", { exact: true })).toBeVisible();
  expect(await reads()).toEqual([0, 1]);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect.poll(reads).toEqual([0, 1, 1]);
  await expect(delay(app)).toBeVisible();
});

test("an accepted rack step keeps the delay list and its focus while the next read waits", async ({ app }) => {
  await install(app, true);
  const reads = () => app.evaluate(() => (window as unknown as Shell).delays.reads);
  const release = () => app.evaluate(() => (window as unknown as Shell).delays.release!());
  await add(app);
  await expect.poll(reads).toEqual([0, 1]);
  await release();
  await expect(delay(app)).toBeVisible();

  // The press precedes the menu, but the edit lands while the menu is open.
  await clickCell(app, 0, 2);
  await app.waitForFunction(() => !!(window as unknown as Shell).delays.acceptStep);
  await delay(app).press("Enter");
  const item = app.getByRole("menuitem", { name: /808 · Saturation/ });
  await expect(item).toBeFocused();
  await app.evaluate(() => (window as unknown as Shell).delays.acceptStep!());
  await expect.poll(reads).toEqual([0, 1, 1]);
  await expect(delay(app)).toBeVisible();
  await expect(item).toBeFocused();
  await release();
  await nextFrame(app);
  await expect(item).toBeFocused();
});
