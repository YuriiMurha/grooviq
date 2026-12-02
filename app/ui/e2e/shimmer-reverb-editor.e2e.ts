import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, test } from "./fixture";
import { PROD_URL } from "./ports";

const presets = (JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets).shimmer_reverb;
const init = presets.Init.map(Math.fround);
const fractional = [0.35, 4.25, 2.25, 0.98, 0.6187, 0.2];

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  shimmerFixture: { holdMeter: () => void; releaseMeter: () => void; refuseNext: () => void; meterHeld: boolean };
};

async function installMixerFixture(page: Page, generation: number) {
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "shimmer_reverb", params: init, preset: null, seed: "0", bypass: false },
          { id: 2, device: "shimmer_reverb", params: fractional, preset: null, seed: "1", bypass: false },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["shimmer_reverb"], unsupported: {},
  };
  // The production Mixer owns selection and guarded edits. Only native IPC is synthetic.
  await page.evaluate(({ snapshot, presets }) => {
    const fixture = window as unknown as FixtureWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let revision = snapshot.revision;
    let inserts = snapshot.mixer.tracks[0].inserts;
    let frames = 0;
    let refusal = false;
    let heldMeter: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.shimmerFixture = {
      meterHeld: false,
      holdMeter: () => { heldMeter = new Promise<void>(resolve => { release = resolve; }); },
      releaseMeter: () => { release?.(); heldMeter = undefined; },
      refuseNext: () => { refusal = true; },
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
      const slot = inserts.find(({ id }) => id === args.insert);
      if (command === "mixer_insert_meter") {
        if (!args.active || args.generation !== snapshot.generation || args.revision !== revision || !slot || slot.bypass) return null;
        const first = slot.id === 1;
        if (first && heldMeter) {
          fixture.shimmerFixture.meterHeld = true;
          await heldMeter;
        }
        frames++;
        return { ...args, frames: String(frames * 64), mixRevision: String(revision),
          before: first ? [0.5, 0.4] : [0.1, 0.05], after: first ? [0.25, 0.2] : [0.01, 0.005] };
      }
      if (command === "mixer_insert_detail") {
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
        || (edit.kind !== "setInsert" && edit.kind !== "applyPreset" && edit.kind !== "setInsertBypass")
        || edit.track !== 0 || !inserts.some(({ id }) => id === edit.insert)) {
        throw new Error("Stale or unexpected insert edit");
      }
      if (refusal) {
        refusal = false;
        return { status: "refused", state: state(), message: "Fixture refused the insert change.", changed: false, createdIds: [] };
      }
      inserts = inserts.map(current => {
        if (current.id !== edit.insert) return current;
        if (edit.kind === "setInsertBypass") return { ...current, bypass: edit.bypass };
        const paramBank = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
        if (paramBank?.length !== 6) throw new Error("Shimmer Reverb requires a full parameter bank");
        return { ...current, params: paramBank.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null };
      });
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { snapshot, presets });
}

async function startDrag(page: Page, knob: Locator) {
  await knob.scrollIntoViewIfNeeded();
  const bounds = await knob.boundingBox();
  if (!bounds) throw new Error("Mix control needs a rendered box");
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 30, { steps: 3 });
}

async function openMixer(app: Page, generation: number) {
  await installMixerFixture(app, generation);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  return {
    inspector,
    open: inspector.getByRole("button", { name: "Open Shimmer Reverb", exact: true }),
    editor: inspector.getByRole("region", { name: "Shimmer Reverb", exact: true }),
  };
}

test.use({ baseURL: PROD_URL });

test("Shimmer edits checked banks, cancels drags and restores the native Init", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  const { inspector, open, editor } = await openMixer(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  await open.first().press("Enter");
  const mix = editor.getByRole("slider", { name: "Mix", exact: true });
  const feedback = editor.getByRole("slider", { name: "Feedback", exact: true });
  const preset = editor.getByRole("button", { name: /^Preset:/ });
  const tail = editor.getByRole("figure", { name: "Nominal tail" });
  const curve = tail.locator("polyline");

  await expect(mix).toHaveAttribute("aria-valuetext", "15%");
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await expect(editor.getByRole("meter", { name: "Input peak" })).toHaveAttribute("aria-valuetext", "-6 dB");
  await expect(editor.getByRole("meter", { name: "Output peak" })).toHaveAttribute("aria-valuetext", "-12 dB");
  await captureMixer(app, editor, info.outputPath("desktop-1440x900"));

  await startDrag(app, mix);
  await expect.poll(async () => Number(await mix.getAttribute("aria-valuenow"))).toBeGreaterThan(init[0]);
  expect(await writes()).toEqual([]);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(mix).toHaveAttribute("aria-valuetext", "15%");
  expect(await writes()).toEqual([]);

  await startDrag(app, mix);
  await expect.poll(async () => Number(await mix.getAttribute("aria-valuenow"))).toBeGreaterThan(init[0]);
  expect(await writes()).toEqual([]);
  await app.mouse.up();
  await expect.poll(async () => (await writes()).length).toBe(1);
  const committed = (await writes())[0];
  expect(committed.kind).toBe("setInsert");
  if (committed.kind !== "setInsert") throw new Error("Expected a complete insert bank");
  expect(committed.params[0]).toBeGreaterThan(init[0]);
  expect(committed.params.slice(1)).toEqual(init.slice(1));
  await expect(preset).toHaveAccessibleName("Preset: Custom");
  await expect(preset).not.toHaveAttribute("aria-disabled", "true");
  await preset.press("Enter");
  await expect(editor.getByRole("option", { name: "Init", exact: true })).toHaveCount(1);
  await editor.getByRole("option", { name: "Fifth mist", exact: true }).click();
  await expect(preset).toBeFocused();
  await expect(preset).toHaveAccessibleName("Preset: Fifth mist");
  await expect(editor.getByRole("radio", { name: "Fifth up" })).toBeChecked();
  await expect.poll(async () => (await writes()).at(-1)).toEqual({ kind: "applyPreset", track: 0, insert: 1, preset: "Fifth mist" });

  const previousCurve = await curve.getAttribute("points");
  await feedback.press("Home");
  await expect(feedback).not.toHaveAttribute("aria-disabled", "true");
  await expect(preset).toHaveAccessibleName("Preset: Custom");
  await expect(tail).toContainText("No recirculation");
  await expect(curve).not.toHaveAttribute("points", previousCurve ?? "");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 1,
    params: presets["Fifth mist"].map((value, index) => index === 3 ? 0 : Math.fround(value)),
  });

  await app.evaluate(() => (window as unknown as FixtureWindow).shimmerFixture.refuseNext());
  await mix.press("Home");
  await expect(inspector.getByText("Fixture refused the insert change.")).toBeVisible();
  await expect(mix).toHaveAttribute("aria-valuetext", "45%");
  await expect(curve).toBeVisible();

  await mix.press("Home");
  await expect(tail).toContainText("Mix at 0%");
  await expect(curve).toHaveCount(0);
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");

  const reset = editor.getByRole("button", { name: "Reset", exact: true });
  await reset.press("Enter");
  await expect(reset).toBeFocused();
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await expect(mix).toHaveAttribute("aria-valuetext", "15%");
  await expect(editor.getByRole("radio", { name: "Octave up" })).toBeChecked();
  expect((await writes()).at(-1)).toEqual({ kind: "setInsert", track: 0, insert: 1, params: init });
  await mix.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open.first()).toBeFocused();
});

test("Shimmer keeps compact pitch blends and retires the previous insert meter", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 900, height: 720 });
  const { inspector, open, editor } = await openMixer(app, (await mock.view()).generation);
  const input = editor.getByRole("meter", { name: "Input peak" });
  const output = editor.getByRole("meter", { name: "Output peak" });
  const unavailable = editor.getByRole("img", { name: "Input peak unavailable" });
  const reads = () => mock.calls("mixer_insert_meter");
  await open.first().press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-6 dB");
  const original = (await reads()).find(({ args }) => args.active === true && args.insert === 1)?.args;
  expect(original).toHaveProperty("lease");
  await app.evaluate(() => (window as unknown as FixtureWindow).shimmerFixture.holdMeter());
  await expect.poll(() => app.evaluate(() => (window as unknown as FixtureWindow).shimmerFixture.meterHeld)).toBe(true);
  await expect(unavailable).toBeVisible();

  await inspector.getByRole("button", { name: "Close insert editor" }).click();
  await open.nth(1).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await app.evaluate(() => (window as unknown as FixtureWindow).shimmerFixture.releaseMeter());
  await expect.poll(async () => (await reads()).some(({ args }) =>
    args.active === false && args.insert === 1 && args.lease === original?.lease,
  )).toBe(true);
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");

  const blend = editor.getByRole("radio", { name: "Blend", exact: true });
  await expect(blend).toBeChecked();
  await expect(editor.getByRole("radiogroup", { name: "Pitch", exact: true }))
    .toHaveAccessibleDescription("Octave down 75% Fifth down 25%");
  await expectCompactFit(app, editor);
  await captureMixer(app, editor, info.outputPath("narrow-900x720"));

  const decay = editor.getByRole("slider", { name: "Decay", exact: true });
  await decay.press("End");
  await expect(decay).not.toHaveAttribute("aria-disabled", "true");
  await expect(blend).toBeChecked();
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit);
  expect(await writes()).toEqual([{
    kind: "setInsert", track: 0, insert: 2,
    params: fractional.map((value, index) => index === 1 ? 20 : value),
  }]);

  await blend.press("ArrowRight");
  const down = editor.getByRole("radio", { name: "Fifth down", exact: true });
  await expect(down).toBeChecked();
  await expect(down).toBeFocused();
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  expect((await writes()).at(-1)).toEqual({
    kind: "setInsert", track: 0, insert: 2,
    params: fractional.map((value, index) => index === 1 ? 20 : index === 2 ? 3 : Math.fround(value)),
  });

  const previous = (await reads()).reverse().find(({ args }) => args.active === true && args.insert === 2)?.args;
  await inspector.getByRole("listitem", { name: "Shimmer Reverb", exact: true })
    .nth(1).getByRole("switch", { name: "On", exact: true }).click();
  await expect(editor.getByRole("figure", { name: "Nominal tail" })).toContainText("Insert bypassed");
  await expect(unavailable).toBeVisible();
  expect(previous).toHaveProperty("lease");
  await expect.poll(async () => (await reads()).some(({ args }) =>
    args.active === false && args.insert === 2 && args.lease === previous?.lease,
  )).toBe(true);
});

async function expectCompactFit(page: Page, editor: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const overflow = await editor.evaluate(root =>
    [root, ...root.querySelectorAll(".insert-editor-display, .insert-editor-section, [role='radiogroup'], [role='slider']")]
      .some(element => element.scrollWidth > element.clientWidth + 1),
  );
  expect(overflow).toBe(false);
  const captions = ["Feedback", "Diffusion", "Modulation"].map(name => ({
    name, label: editor.getByRole("slider", { name, exact: true }).locator(".dk-label"),
  }));
  captions.push(...["Octave down 75%", "Fifth down 25%"].map(name => ({
    name, label: editor.getByText(name, { exact: true }),
  })));
  for (const { name, label } of captions) {
    const lines = await label.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    });
    expect(lines, `${name} fits on one line`).toBe(1);
  }
}

async function captureMixer(page: Page, editor: Locator, path: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const audioNotice = page.locator(".toast").filter({ hasText: "no audio device" });
  if (await audioNotice.isVisible()) await audioNotice.getByRole("button", { name: "Dismiss" }).click();
  const display = editor.locator(".insert-editor-display");
  await display.evaluate(element => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${path}-overview.png`, scale: "css" });
  await editor.getByRole("region", { name: "Pitch & tail", exact: true }).evaluate(element => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${path}-pitch.png`, scale: "css" });
  await editor.getByRole("region", { name: "Output", exact: true }).evaluate(element => element.scrollIntoView({ block: "end" }));
  await page.screenshot({ path: `${path}-output.png`, scale: "css" });
}
