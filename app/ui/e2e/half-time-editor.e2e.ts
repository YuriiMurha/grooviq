import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MixerEdit, MixerInsert, MixerSnapshot } from "../src/api/mixer";
import { themes } from "../src/theme/preference";
import { expect, project, soundsFor, test } from "./fixture";

const load = (name: string) => JSON.parse(readFileSync(
  new URL(`../../../tests/fixtures/effect-${name}.json`, import.meta.url), "utf8",
));
const params = load("params") as Record<string, { default: number }[]>;
const init = params.half_time.map(p => p.default);
const presets = load("presets").half_time as Record<string, number[]>;

type Shell = Window & {
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: {
    calls: { cmd: string; args: Record<string, unknown>; at: number }[];
    stale: boolean;
    holdWrite?: boolean;
    releaseWrite?: () => void;
  };
};

// Replace only the native Mixer requests. The transport runs through the fixture's live stream.
async function install(page: Page, generation: number) {
  await page.evaluate(({ init, presets, generation, effects }) => {
    const { __TAURI_INTERNALS__: shell, __grooviqMock: mock } = window as unknown as Shell;
    const invoke = shell.invoke.bind(shell);
    let revision = 0;
    let frames = 0;
    let slot: MixerInsert | undefined;
    const state = (): MixerSnapshot => ({
      generation, revision, sources: [], effects, unsupported: {}, routeInputs: [{ track: 0, from: [] }],
      mixer: {
        mode: "routed", sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: slot ? 2 : 1, nextSendId: 1,
        tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
          inserts: slot ? [slot] : [] }],
      },
    });
    shell.invoke = async (cmd, args = {}, options) => {
      if (!cmd.startsWith("mixer_")) return invoke(cmd, args, options);
      mock.calls.push({ cmd, args: structuredClone(args), at: performance.now() });
      if (cmd === "mixer_view") return state();
      if (cmd === "mixer_meter") return null;
      if (cmd === "mixer_insert_meter") {
        if (!args.active || args.revision !== revision) return null;
        if (!mock.stale) frames += 2400;
        return { ...args, frames: String(frames), mixRevision: String(revision),
          before: [0.25, 0.5], after: [0.1, 0.05] };
      }
      if (cmd === "mixer_insert_detail" && slot && args.insert === slot.id && args.revision === revision) {
        return { status: "applied", detail: { ...args, effectId: slot.device, params: slot.params, active: !slot.bypass,
          preset: slot.preset, factoryPresets: Object.keys(presets) } };
      }
      if (cmd !== "mixer_edit") throw new Error("Unexpected mixer command");
      const request = JSON.parse(String(args.requestJson));
      const edit = request.edit as MixerEdit;
      if (request.generation !== generation || request.revision !== revision || !("track" in edit) || edit.track !== 0) {
        throw new Error("Unexpected target");
      }
      if (edit.kind === "addInsert" && !slot && edit.effectId === "half_time") {
        slot = { id: 1, device: edit.effectId, params: init, preset: null, seed: "0", bypass: false };
      } else if (edit.kind === "applyPreset" && slot && slot.id === edit.insert) {
        slot = { ...slot, params: presets[edit.preset], preset: edit.preset };
      } else if (edit.kind === "setInsert" && slot && slot.id === edit.insert) {
        if (mock.holdWrite) await new Promise<void>(resolve => { mock.releaseWrite = resolve; });
        slot = { ...slot, params: edit.params, preset: null };
      } else if (edit.kind === "setInsertBypass" && slot && slot.id === edit.insert) {
        slot = { ...slot, bypass: edit.bypass };
      } else throw new Error("Unexpected insert change");
      revision++;
      return { status: "applied", state: state(), changed: true, message: null,
        createdIds: edit.kind === "addInsert" ? [{ kind: "insert", id: 1 }] : [] };
    };
  }, { generation, init, presets, effects: Object.keys(params) });
}

test.use({ seed: { project: project(["Kick"], {}, { bpm: 96 }), files: soundsFor(["Kick"]) } });

test("Half-time edits a Mixer slot and shows only fresh, playing insert peaks", async ({ app, mock }, info) => {
  await install(app, (await mock.view()).generation);
  const notice = app.locator(".toast").filter({ hasText: "no audio device" });
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  await inspector.getByRole("button", { name: /Insert chain/ }).press("Enter");
  await app.keyboard.press("h");
  await app.keyboard.press("Enter");
  const open = inspector.getByRole("button", { name: "Open Half-time", exact: true });
  await open.press("Enter");
  const editor = inspector.getByRole("region", { name: "Half-time", exact: true });
  const timing = editor.getByRole("radio", { name: "Timing" });
  const signal = editor.getByRole("radio", { name: "Signal" });
  const mix = editor.getByRole("slider", { name: "Mix" });
  const smooth = editor.getByRole("slider", { name: "Smoothing" });
  await expect(timing).toBeChecked();
  await expect(smooth).toHaveAttribute("aria-valuetext", "7.5 ms");
  await expect(editor.getByRole("img", { name: /1\.25 s.*2\.5 s/ })).toBeVisible();
  await app.evaluate(async () => { await document.fonts.ready; });
  await app.screenshot({ path: info.outputPath("desktop.png"), scale: "css" });
  await app.setViewportSize({ width: 900, height: 560 });
  await app.emulateMedia({ reducedMotion: "reduce" });
  await inspector.getByRole("button", { name: /Insert chain/ }).press("Enter");
  const picker = app.getByRole("listbox", { name: "Insert chain" });
  await expect(picker).toBeFocused();
  await app.screenshot({ path: info.outputPath("overlays.png"), scale: "css" });
  await picker.press("Escape");
  if (await notice.isVisible()) await notice.getByRole("button", { name: "Dismiss" }).click();
  for (const { id } of themes) {
    await app.evaluate(id => { document.documentElement.dataset.theme = id; }, id);
    const box = await editor.boundingBox();
    expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 900 && box.y + box.height <= 560).toBe(true);
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await app.screenshot({ path: info.outputPath(`narrow-${id}.png`), scale: "css" });
  }
  await app.evaluate(() => { document.documentElement.dataset.theme = "riso"; });
  await app.getByRole("button", { name: /^Beats per bar:/ }).press("Enter");
  await app.keyboard.press("ArrowUp");
  await app.keyboard.press("Enter");
  await expect(editor.getByRole("radio", { name: "4 quarter notes" })).toBeChecked();
  await expect(editor.getByRole("img", { name: /2\.5 s.*4 quarter notes/ })).toBeVisible();
  await app.screenshot({ path: info.outputPath("three-four.png"), scale: "css" });
  const fourQuarters = editor.getByRole("radio", { name: "4 quarter notes" });
  await fourQuarters.focus();
  await mock.emit("edit-history", false);
  const oneBar = editor.getByRole("radio", { name: "1 bar", exact: true });
  await expect(oneBar).toBeChecked();
  await expect(oneBar).toBeFocused();
  await app.screenshot({ path: info.outputPath("undo-focus.png"), scale: "css" });
  await mock.emit("edit-history", true);
  await expect(fourQuarters).toBeFocused();
  await editor.getByRole("button", { name: "Low Orbit" }).press("Enter");
  await expect(editor.getByRole("radio", { name: "Quarter speed" })).toBeChecked();
  await expect(smooth).toHaveAttribute("aria-valuetext", "13.5 ms");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await mix.press("Home");
  const writes = async () => (await mock.calls("mixer_edit")).map(c => JSON.parse(String(c.args.requestJson)).edit);
  await expect.poll(async () => (await writes()).at(-1)).toMatchObject({ kind: "setInsert", params: [1, 3, 45, 0, -2, 120] });
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await editor.getByRole("button", { name: "Pocket Shift" }).press("Enter");
  await expect(mix).toHaveAttribute("aria-valuetext", "70%");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await editor.getByRole("radio", { name: "Half speed" }).press("ArrowRight");
  await expect.poll(async () => (await writes()).at(-1)).toMatchObject({ params: [1, 1, 20, 0.7, 0, 120] });
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await editor.getByRole("button", { name: "Init" }).press("Enter");
  await expect(mix).toHaveAttribute("aria-valuetext", "100%");
  const edits = await writes();
  expect(await mock.calls("mixer_insert_meter")).toHaveLength(0);
  await timing.press("ArrowRight");
  await expect(signal).toBeChecked();
  await expect(editor.getByText("Playback stopped")).toBeVisible();
  await app.getByRole("button", { name: "Play", exact: true }).click();
  const peaks = editor.getByRole("img", { name: /Input -6\.0 dB, output -20\.0 dB/ });
  await expect(peaks).toBeVisible();
  await expect.poll(async () => (await mock.calls("mixer_insert_meter")).length).toBeGreaterThan(15);
  await app.screenshot({ path: info.outputPath("signal.png"), scale: "css" });
  await mock.eval("m => { m.stale = true; }");
  await expect(editor.getByText("Levels unavailable")).toBeVisible();
  await expect(peaks).toHaveCount(0);
  await mock.eval("m => { m.stale = false; }");
  await expect(peaks).toBeVisible();
  await mock.eval("m => m.pauseLive(true)");
  await expect(editor.getByText("Levels unavailable")).toBeVisible();
  await mock.eval("m => m.pauseLive(false)");
  await expect(peaks).toBeVisible();
  await app.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(editor.getByText("Playback stopped")).toBeVisible();
  await expect.poll(async () => (await mock.calls("mixer_insert_meter")).at(-1)?.args.active).toBe(false);
  await signal.press("ArrowLeft");
  await expect(timing).toBeChecked();
  expect(await writes()).toEqual(edits);
  await timing.press("ArrowRight");
  await expect(editor.getByText("Playback stopped")).toBeVisible();
  await mock.eval("m => { m.holdWrite = true; }");
  await smooth.press("ArrowUp");
  await expect.poll(() => mock.eval("m => !!m.releaseWrite")).toBe(true);
  await expect(editor.getByText("Updating insert…")).toBeVisible();
  await expect(editor.getByRole("status")).toHaveText("Playback stopped");
  await app.screenshot({ path: info.outputPath("stopped-write.png"), scale: "css" });
  await app.setViewportSize({ width: 1280, height: 800 });
  await app.screenshot({ path: info.outputPath("desktop-write.png"), scale: "css" });
  await app.setViewportSize({ width: 900, height: 560 });
  await mock.eval("m => { m.holdWrite = false; m.releaseWrite(); m.releaseWrite = undefined; }");
  await expect(editor.getByText("Updating insert…")).toHaveCount(0);
  await expect(editor.getByText("Playback stopped")).toBeVisible();
  await app.getByRole("button", { name: "Play", exact: true }).click();
  await expect(peaks).toBeVisible();
  await mock.eval("m => { m.holdWrite = true; }");
  await mix.press("ArrowDown");
  await expect(editor.getByRole("img", { name: /^Last reading.*-6\.0 dB.*-20\.0 dB/ })).toBeVisible();
  await app.screenshot({ path: info.outputPath("pending.png"), scale: "css" });
  await expect.poll(() => mock.eval("m => !!m.releaseWrite")).toBe(true);
  await mock.eval("m => { m.holdWrite = false; m.releaseWrite(); }");
  await expect(editor.getByRole("img", { name: /^Input -6\.0 dB/ })).toBeVisible();
  const active = inspector.getByRole("switch", { name: "On", exact: true });
  await active.press("Enter");
  await expect(editor.getByText("Bypassed")).toBeVisible();
  await expect(peaks).toHaveCount(0);
  await app.screenshot({ path: info.outputPath("bypass.png"), scale: "css" });
  await active.press("Enter");
  await expect(peaks).toBeVisible();
  const requests = () => mock.calls("mixer_insert_meter");
  const last = (await requests()).at(-1)?.args;
  expect(last?.active).toBe(true);
  await signal.press("Escape");
  await expect(open).toBeFocused();
  await expect.poll(async () => (await requests()).at(-1)?.args).toMatchObject({ active: false, lease: last?.lease });
  const released = (await requests()).length;
  // Leave playback running for four more meter periods to catch an orphaned timer.
  await app.waitForTimeout(200);
  expect(await requests()).toHaveLength(released);
});
