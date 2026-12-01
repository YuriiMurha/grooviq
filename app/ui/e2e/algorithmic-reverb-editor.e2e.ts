import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, test } from "./fixture";
import { PROD_URL } from "./ports";

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
const presets = (JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets).algorithmic_reverb;
const init = params.algorithmic_reverb.map(({ default: value }) => Math.fround(value));
const bankWith = (patch: Record<number, number>) => init.map((value, index) => patch[index] ?? value);

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  reverbFixture: { holdMeter: () => void; releaseMeter: () => void; refuseNext: () => void; freezeMeter: () => void; meterHeld: boolean };
};

async function installMixerFixture(page: Page, generation: number) {
  const second = bankWith({ 0: 3.25, 1: 1.996, 3: 0.1, 12: 0.05 });
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "algorithmic_reverb", params: init, preset: null, seed: "0", bypass: false },
          { id: 2, device: "algorithmic_reverb", params: second, preset: null, seed: "1", bypass: false },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["algorithmic_reverb"],
    unsupported: {},
  };
  // Keep the Mixer and its guarded owner real. The fixture supplies only native mixer IPC.
  await page.evaluate(({ snapshot, presets }) => {
    const fixture = window as unknown as FixtureWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let revision = snapshot.revision;
    let inserts = snapshot.mixer.tracks[0].inserts;
    let frames = 0;
    let refusal = false;
    let frozen = false;
    let heldMeter: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.reverbFixture = {
      meterHeld: false,
      holdMeter: () => { heldMeter = new Promise<void>((resolve) => { release = resolve; }); },
      releaseMeter: () => { release?.(); heldMeter = undefined; },
      refuseNext: () => { refusal = true; },
      freezeMeter: () => { frozen = true; },
    };
    const state = () => ({
      ...snapshot, revision,
      mixer: { ...snapshot.mixer, tracks: [{ ...snapshot.mixer.tracks[0], inserts }] },
    });
    shell.invoke = async (command, args = {}, options) => {
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      fixture.__grooviqMock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_view") return state();
      if (command === "mixer_meter") return null;
      if (command === "mixer_insert_meter") {
        if (!args.active || args.generation !== snapshot.generation || args.revision !== revision) return null;
        const first = args.insert === 1;
        if (first && heldMeter) {
          fixture.reverbFixture.meterHeld = true;
          await heldMeter;
        }
        if (!frozen) frames++;
        return { ...args, frames: String(frames * 64), mixRevision: String(revision),
          before: first ? [0.5, 0.4] : [0.1, 0.05], after: first ? [0.25, 0.2] : [0.01, 0.005] };
      }
      if (command === "mixer_insert_detail") {
        const slot = inserts.find(({ id }) => id === args.insert);
        if (!slot || args.track !== 0 || args.generation !== snapshot.generation || args.revision !== revision) {
          throw new Error("Stale insert detail");
        }
        const detail: MixerInsertDetail = {
          generation: snapshot.generation, revision, track: 0, insert: slot.id, effectId: slot.device,
          params: slot.params, active: !slot.bypass, preset: slot.preset, factoryPresets: Object.keys(presets),
        };
        return { status: "applied", detail };
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer command: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (request.generation !== snapshot.generation || request.revision !== revision
        || (edit.kind !== "setInsert" && edit.kind !== "applyPreset") || edit.track !== 0
        || !inserts.some(({ id }) => id === edit.insert)) throw new Error("Stale or unexpected insert edit");
      if (refusal) {
        refusal = false;
        return { status: "refused", state: state(), message: "Fixture refused the insert change.", changed: false, createdIds: [] };
      }
      const paramBank = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
      if (paramBank?.length !== 13) throw new Error("Algorithmic Reverb requires a full parameter bank");
      inserts = inserts.map(slot => slot.id === edit.insert
        ? { ...slot, params: paramBank.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null }
        : slot);
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { snapshot, presets });
}

async function startDrag(page: Page, knob: Locator) {
  await knob.scrollIntoViewIfNeeded();
  const bounds = await knob.boundingBox();
  if (!bounds) throw new Error("The Mix control needs a rendered box");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 - 30, { steps: 3 });
}

test.use({ baseURL: PROD_URL });

const setup = async (app: Page, generation: number) => {
  await installMixerFixture(app, generation);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  return {
    inspector,
    open: inspector.getByRole("button", { name: "Open Algorithmic Reverb", exact: true }),
    editor: inspector.getByRole("region", { name: "Algorithmic Reverb", exact: true }),
  };
};

test("Algorithmic Reverb edits checked banks, changes timing model and restores native Init", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  const { inspector, open, editor } = await setup(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  await open.first().press("Enter");
  const mix = editor.getByRole("slider", { name: "Mix", exact: true });
  const predelay = editor.getByRole("slider", { name: "Predelay", exact: true });
  const size = editor.getByRole("slider", { name: "Size", exact: true });
  const decay = editor.getByRole("slider", { name: "Decay", exact: true });
  const duration = editor.getByRole("slider", { name: "Nonlinear time", exact: true });
  const preset = editor.getByRole("button", { name: /^Preset:/ });
  const tail = editor.getByRole("figure", { name: "Estimated tail" });
  const room = editor.getByRole("radio", { name: "Room", exact: true });
  const nonlinear = editor.getByRole("radio", { name: "Nonlinear", exact: true });

  await expect(mix).toHaveAttribute("aria-valuetext", "25%");
  await expect(room).toBeChecked();
  await expect(tail).toContainText("15 ms predelay");
  await expect(tail).toContainText("55.5 ms wet offset");
  await expect(tail).toContainText("2 s RT60");
  await expect(editor.getByRole("meter", { name: "Input peak" })).toHaveAttribute("aria-valuetext", "-6 dB");
  await expectTimingLabelsToFit(app, editor);
  await captureMixer(app, editor, info.outputPath("desktop-room"));

  await startDrag(app, mix);
  await expect.poll(async () => Number(await mix.getAttribute("aria-valuenow"))).toBeGreaterThan(0.25);
  expect(await writes()).toEqual([]);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(mix).toHaveAttribute("aria-valuenow", "0.25");
  expect(await writes()).toEqual([]);

  await predelay.press("End");
  await expect(tail).toContainText("250 ms predelay");
  await expect(predelay).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 1, params: bankWith({ 2: 250 }),
  });

  await room.press("End");
  await expect(nonlinear).toBeChecked();
  await expect(nonlinear).toBeFocused();
  await expect(tail).toContainText("300 ms cloud");
  await expect(tail).not.toContainText("RT60");
  await expect(nonlinear).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 1, params: bankWith({ 0: 4, 2: 250 }),
  });
  await decay.press("End");
  await expect(decay).toHaveAttribute("aria-valuetext", "20 s");
  await expect(decay).not.toHaveAttribute("aria-disabled", "true");
  await expect(tail).toContainText("300 ms cloud");
  await duration.press("End");
  await expect(tail).toContainText("1 s cloud");
  await expect(duration).not.toHaveAttribute("aria-disabled", "true");

  await preset.press("Enter");
  await editor.getByRole("option", { name: "Rising Cloud", exact: true }).click();
  await expect(preset).toBeFocused();
  await expect(preset).toHaveAccessibleName("Preset: Rising Cloud");
  await expect(tail).toContainText("400 ms cloud");
  expect((await writes()).at(-1)).toEqual({ kind: "applyPreset", track: 0, insert: 1, preset: "Rising Cloud" });

  await mix.press("End");
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 1,
    params: presets["Rising Cloud"].map((value, index) => index === 10 ? 1 : Math.fround(value)),
  });

  await app.evaluate(() => (window as unknown as FixtureWindow).reverbFixture.refuseNext());
  await mix.press("Home");
  await expect(inspector.getByText("Fixture refused the insert change.")).toBeVisible();
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  const reset = editor.getByRole("button", { name: "Reset", exact: true });
  await expect(reset).toBeEnabled();
  await reset.press("Enter");
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await expect(mix).toHaveAttribute("aria-valuetext", "25%");
  await expect(room).toBeChecked();
  expect((await writes()).at(-1)).toEqual({ kind: "setInsert", track: 0, insert: 1, params: init });
  const curve = tail.locator(".algorithmic-reverb-decay");
  const beforeSize = await curve.getAttribute("points") ?? "";
  expect(beforeSize.length).toBeGreaterThan(0);
  await size.press("End");
  await expect(tail).toContainText("95.5 ms wet offset");
  await expect(tail).toContainText("2 s RT60");
  await expect(curve).not.toHaveAttribute("points", beforeSize);
  await expect(size).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 1, params: bankWith({ 4: 1 }),
  });
  await mix.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open.first()).toBeFocused();
});

test("Algorithmic Reverb fits the compact inspector and retires stale meter data", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 900, height: 720 });
  const { inspector, open, editor } = await setup(app, (await mock.view()).generation);
  const input = editor.getByRole("meter", { name: "Input peak" });
  const output = editor.getByRole("meter", { name: "Output peak" });
  const action = (name: "holdMeter" | "releaseMeter" | "freezeMeter") =>
    app.evaluate(name => (window as unknown as FixtureWindow).reverbFixture[name](), name);
  await open.first().press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-6 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-12 dB");
  const reads = () => mock.calls("mixer_insert_meter");
  const original = (await reads()).find(({ args }) => args.active === true && args.insert === 1)?.args;
  expect(original).toHaveProperty("lease");
  await action("holdMeter");
  await expect.poll(() => app.evaluate(() => (window as unknown as FixtureWindow).reverbFixture.meterHeld)).toBe(true);
  await expect(editor.getByRole("img", { name: "Input peak unavailable" })).toBeVisible();
  await inspector.getByRole("button", { name: "Close insert editor" }).click();
  await open.nth(1).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await action("releaseMeter");
  await expect.poll(async () => (await reads()).some(({ args }) =>
    args.active === false && args.insert === 1 && args.lease === original?.lease,
  )).toBe(true);
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");

  const blend = editor.getByRole("radio", { name: "Blend", exact: true });
  await expect(blend).toBeChecked();
  await expect(editor.getByRole("radiogroup", { name: "Algorithm", exact: true }))
    .toHaveAccessibleDescription("Chamber 75% · Nonlinear 25%");
  const colour = editor.getByRole("slider", { name: "Colour", exact: true });
  await expect(colour).toHaveAttribute("aria-valuenow", "1.996");
  await expect(colour).toHaveAttribute("aria-valuetext", "Warm–Dark >99%");
  await expect(editor.getByRole("figure", { name: "Estimated tail" })).toContainText("50 ms cloud");
  await expectTimingLabelsToFit(app, editor);
  const overflow = await editor.evaluate(root =>
    [root, ...root.querySelectorAll(".insert-editor-display, .insert-editor-section, [role='radiogroup'], [role='slider']")]
      .some(element => element.scrollWidth > element.clientWidth + 1),
  );
  expect(overflow).toBe(false);
  await captureMixer(app, editor, info.outputPath("compact-blend"));

  await blend.press("ArrowRight");
  await expect(editor.getByRole("radio", { name: "Nonlinear", exact: true })).toBeChecked();
  await expect(editor.getByRole("radio", { name: "Nonlinear", exact: true })).toBeFocused();
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  expect((await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit)).toEqual([{
    kind: "setInsert", track: 0, insert: 2,
    params: bankWith({ 0: 4, 1: 1.996, 3: 0.1, 12: 0.05 }),
  }]);
  await action("freezeMeter");
  await expect(editor.getByRole("img", { name: "Input peak unavailable" })).toBeVisible();
  await expect(editor.getByRole("img", { name: "Output peak unavailable" })).toBeVisible();
});

async function expectTimingLabelsToFit(page: Page, editor: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  for (const name of ["Predelay", "Diffusion"]) {
    const caption = editor.getByRole("slider", { name, exact: true }).locator(".dk-label");
    const lines = await caption.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    });
    expect(lines, `${name} caption fits on one line`).toBe(1);
  }
}

async function captureMixer(page: Page, editor: Locator, path: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const audioNotice = page.locator(".toast").filter({ hasText: "no audio device" });
  if (await audioNotice.isVisible()) await audioNotice.getByRole("button", { name: "Dismiss" }).click();
  const display = editor.locator(".insert-editor-display");
  await display.evaluate(element => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${path}-tail.png`, scale: "css" });
  await editor.getByRole("region", { name: "Space", exact: true })
    .evaluate(element => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${path}-space.png`, scale: "css" });
  await editor.getByRole("region", { name: "Output", exact: true })
    .evaluate(element => element.scrollIntoView({ block: "end" }));
  await page.screenshot({ path: `${path}-output.png`, scale: "css" });
}
