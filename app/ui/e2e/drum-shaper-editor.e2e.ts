import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import { expect, project, soundsFor, test } from "./fixture";

const INIT = [0, 0, 0, 1, 0, 1, 0];
const PRESETS = {
  "Kick Punch": [6, -3, 0, 0, 0.1, 1, -2],
  "Snare Body": [2, 6, 1, 1, 0.2, 0.8, -3],
  "Bus Softening": [-4, 2, 2, 2, 0.05, 0.7, -1],
};

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { view: () => { generation: number }; calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  __insertFixture: { holdDetail: () => void; releaseDetail: () => void; refuseNext: () => void };
};

async function installMixerFixture(page: Page, generation: number) {
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "drum_shaper", params: INIT, preset: null, seed: "0", bypass: false },
          { id: 2, device: "drum_shaper", params: [0, 0, 0.25, 1.6, 0, 1, 0], preset: null, seed: "1", bypass: true },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["drum_shaper"],
    unsupported: { mute: "Mute unavailable.", solo: "Solo unavailable.", bypass: "Bypass unavailable.", detector: "Detector unavailable." },
  };
  await page.evaluate(({ snapshot, presets }) => {
    // The app and mixer host run normally. Only the native mixer IPC has a silent stand-in.
    const fixture = window as unknown as FixtureWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let revision = snapshot.revision;
    let inserts = snapshot.mixer.tracks[0].inserts;
    let refusal = false;
    let detailHold: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.__insertFixture = {
      holdDetail: () => { detailHold = new Promise<void>((resolve) => { release = resolve; }); },
      releaseDetail: () => { release?.(); detailHold = undefined; },
      refuseNext: () => { refusal = true; },
    };
    const state = () => ({
      ...snapshot, generation: fixture.__grooviqMock.view().generation, revision,
      mixer: { ...snapshot.mixer, tracks: [{ ...snapshot.mixer.tracks[0], inserts }] },
    });
    shell.invoke = async (command, args = {}, options) => {
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      fixture.__grooviqMock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_meter") return null;
      if (command === "mixer_view") return state();
      if (command === "mixer_insert_detail") {
        const slot = inserts.find(({ id }) => id === args.insert);
        if (!slot || args.track !== 0 || args.generation !== state().generation || args.revision !== revision) throw new Error("Stale detail request");
        const detail: MixerInsertDetail = {
          generation: state().generation, revision, track: 0, insert: slot.id, effectId: slot.device,
          active: !slot.bypass, params: slot.params, preset: slot.preset, factoryPresets: Object.keys(presets),
        };
        await detailHold;
        return { status: "applied", detail };
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer request: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (refusal) {
        refusal = false;
        return { status: "refused", state: state(), message: "Mixer fixture refused this edit.", changed: false, createdIds: [] };
      }
      if (request.generation !== state().generation || request.revision !== revision || !("insert" in edit)
        || !inserts.some(({ id }) => id === edit.insert) || edit.track !== 0) throw new Error("Stale mixer write");
      if (edit.kind === "removeInsert") inserts = inserts.filter(({ id }) => id !== edit.insert);
      else if (edit.kind === "setInsert" || edit.kind === "applyPreset") {
        const params = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
        if (params?.length !== 7) throw new Error("A complete Drum Shaper bank is required");
        inserts = inserts.map((slot) => slot.id === edit.insert
          ? { ...slot, params: params.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null } : slot);
      } else throw new Error(`Unexpected edit: ${edit.kind}`);
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { snapshot, presets: PRESETS });
}

async function startDrag(page: Page, knob: Locator, distance: number) {
  await knob.scrollIntoViewIfNeeded();
  const bounds = await knob.boundingBox();
  if (!bounds) throw new Error("The displayed slider must have bounds");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 - distance, { steps: 3 });
}

test.use({ seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) }, viewport: { width: 900, height: 720 }, reducedMotion: "no-preference" });

test("Drum Shaper keeps checked controls focused and commits only completed edits", async ({ app, mock }, info) => {
  await installMixerFixture(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  const fixture = (action: keyof FixtureWindow["__insertFixture"]) => app.evaluate((action) => (window as unknown as FixtureWindow).__insertFixture[action](), action);

  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Drum Shaper", exact: true });
  const editor = inspector.getByRole("region", { name: "Drum Shaper controls" });
  const attack = editor.getByRole("slider", { name: "Attack" });
  const sustain = editor.getByRole("slider", { name: "Sustain" });
  const picker = editor.getByRole("button", { name: /^Preset:/ });
  const scope = editor.getByRole("img");
  await open.nth(0).press("Enter");
  await expect(attack).toHaveAttribute("aria-valuenow", "0");
  await expect(editor.getByRole("radio", { name: "Kick" })).toBeChecked();
  await expect(editor.getByRole("radio", { name: "Natural" })).toBeChecked();
  await expect(editor.getByRole("slider", { name: "Mix" })).toHaveAttribute("aria-valuenow", "1");
  await expect(scope.locator("polyline")).toHaveCount(0);

  const demo = editor.getByRole("button", { name: "Run silent demo" });
  await demo.press("Enter");
  const sweep = scope.locator("clipPath rect");
  await expect.poll(() => sweep.evaluate((node) => getComputedStyle(node).animationName)).not.toBe("none");
  await expect(scope.locator("polyline")).toHaveCount(2);
  await app.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => sweep.evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
  await expect(scope.locator("polyline").first()).toBeVisible();
  const plotShot = info.outputPath("silent-paired-peaks.png");
  await scope.screenshot({ path: plotShot, scale: "css" });
  await info.attach("silent-paired-peaks", { path: plotShot, contentType: "image/png" });
  await editor.getByRole("button", { name: "Show live" }).press("Enter");
  await expect(demo).toBeFocused();
  await expect(scope.locator("polyline")).toHaveCount(0);

  await picker.press("Enter");
  await expect(editor.getByRole("option")).toHaveCount(4);
  await app.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await picker.press("Enter");
  const factory = editor.getByRole("option", { name: "Snare Body" });
  await factory.click();
  await expect(attack).toHaveAttribute("aria-valuenow", "2");
  await expect(picker).toBeFocused();
  expect(await writes()).toEqual([{ kind: "applyPreset", track: 0, insert: 1, preset: "Snare Body" }]);

  await fixture("holdDetail");
  await startDrag(app, attack, 45);
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  expect(await writes()).toHaveLength(1);
  await app.mouse.up();
  await expect.poll(writes).toHaveLength(2);
  await expect(attack).toBeFocused();
  await attack.press("Space");
  await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
  await attack.press("Space");
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);
  await expect(attack).toHaveAttribute("aria-disabled", "true");
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  await attack.press("Home");
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  expect(await writes()).toHaveLength(2);
  await fixture("releaseDetail");
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  await expect(attack).toBeFocused();
  expect((await writes())[1]).toMatchObject({ kind: "setInsert", track: 0, insert: 1, params: [expect.closeTo(8, 0), 6, 1, 1, expect.closeTo(0.2), expect.closeTo(0.8), -3] });

  await startDrag(app, attack, -30);
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(4, 0);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  expect(await writes()).toHaveLength(2);

  await startDrag(app, attack, -30);
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(4, 0);
  await sustain.focus();
  await app.mouse.up();
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  expect(await writes()).toHaveLength(2);

  await fixture("refuseNext");
  await attack.press("Home");
  await expect(inspector.getByRole("status").filter({ hasText: "Mixer fixture refused this edit." })).toBeVisible();
  await expect.poll(async () => Number(await attack.getAttribute("aria-valuenow"))).toBeCloseTo(8, 0);
  await expect(attack).toBeFocused();
  expect(await writes()).toHaveLength(3);

  await attack.dblclick();
  await expect(attack).toHaveAttribute("aria-valuenow", "0");
  expect((await writes())[3]).toMatchObject({ kind: "setInsert", params: [0, 6, 1, 1, expect.closeTo(0.2), expect.closeTo(0.8), -3] });
  await sustain.dispatchEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true });
  await sustain.dispatchEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true });
  await expect(sustain).toHaveAttribute("aria-valuenow", "7.2");
  await expect.poll(writes).toHaveLength(5);

  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(sustain).toHaveAttribute("aria-valuenow", "0");
  expect((await writes())[5]).toEqual({ kind: "setInsert", track: 0, insert: 1, params: INIT });
  await editor.getByRole("radio", { name: "Kick" }).press("ArrowRight");
  await expect(editor.getByRole("radio", { name: "Snare" })).toBeChecked();
  await expect(editor.getByRole("radio", { name: "Snare" })).toBeFocused();

  await attack.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open.nth(0)).toBeFocused();
  await open.nth(1).press("Enter");
  await expect(attack).toHaveAttribute("aria-valuenow", "0");
  await inspector.getByRole("button", { name: "Close insert editor" }).press("Enter");
  await expect(open.nth(1)).toBeFocused();
  await open.nth(1).press("Enter");
  await expect(editor.getByRole("slider", { name: "Attack" })).toHaveAttribute("aria-valuenow", "0");
  await expect(editor.getByRole("radiogroup", { name: "Curve" })).toHaveAccessibleDescription("Natural 40% · Smooth 60%");
  await attack.press("End");
  await expect(attack).toHaveAttribute("aria-valuenow", "12");
  expect((await writes()).at(-1)).toMatchObject({ kind: "setInsert", insert: 2, params: [12, 0, 0.25, expect.closeTo(1.6), 0, 1, 0] });

  await startDrag(app, sustain, 45);
  await expect.poll(async () => Number(await sustain.getAttribute("aria-valuenow"))).toBeCloseTo(6, 0);
  await inspector.getByRole("button", { name: "Remove Drum Shaper" }).nth(1).evaluate((button: HTMLButtonElement) => button.click());
  await expect(editor).toHaveCount(0);
  await app.mouse.up();
  expect((await writes()).slice(8)).toEqual([{ kind: "removeInsert", track: 0, insert: 2 }]);
  await expect(app.getByRole("button", { name: "Master", exact: true })).toBeFocused();

  await open.nth(0).press("Enter");
  await expect(attack).toHaveAttribute("aria-valuenow", "0");
  await startDrag(app, attack, 45);
  await app.keyboard.press("ControlOrMeta+n");
  await expect.poll(async () => (await mock.calls("project_new")).length).toBe(1);
  await expect(editor).toHaveCount(0);
  await app.mouse.up();
  expect(await writes()).toHaveLength(9);
});
