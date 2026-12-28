import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, project, soundsFor, test } from "./fixture";

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
const presets = (JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets).character_delay;
const init = params.character_delay.map(({ default: value }) => Math.fround(value));

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  characterDelayFixture: { holdMeter: () => void; releaseMeter: () => void; refuseNext: () => void; meterHeld: boolean };
};

async function installMixerFixture(page: Page, generation: number) {
  const second = init.map((value, index) => index === 7 ? 0.5 : value);
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "character_delay", params: init, preset: null, seed: "0", bypass: false },
          { id: 2, device: "character_delay", params: second, preset: null, seed: "1", bypass: false },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["character_delay"],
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
    let heldMeter: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.characterDelayFixture = {
      meterHeld: false,
      holdMeter: () => { heldMeter = new Promise<void>((resolve) => { release = resolve; }); },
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
      if (command === "mixer_insert_meter") {
        if (!args.active || args.generation !== snapshot.generation || args.revision !== revision) return null;
        const first = args.insert === 1;
        if (first && heldMeter) {
          fixture.characterDelayFixture.meterHeld = true;
          await heldMeter;
        }
        return { ...args, frames: String(++frames * 64), mixRevision: String(revision),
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
      if (paramBank?.length !== 15) throw new Error("Character Delay requires a full parameter bank");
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

test.use({ seed: { project: project(["Kick"], {}, { bpm: 96 }), files: soundsFor(["Kick"]) }, viewport: { width: 900, height: 720 } });

test("Character Delay previews then commits checked edits and retains its audible Init", async ({ app, mock }) => {
  await installMixerFixture(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Character Delay", exact: true }).first();
  await open.press("Enter");
  const editor = inspector.getByRole("region", { name: "Character Delay", exact: true });
  const mix = editor.getByRole("slider", { name: "Mix", exact: true });
  await expect(mix).toHaveAttribute("aria-valuetext", "25%");
  await expect(editor.getByText("312.5 ms per repeat", { exact: true })).toBeVisible();
  await startDrag(app, mix);
  await expect.poll(async () => Number(await mix.getAttribute("aria-valuenow"))).toBeGreaterThan(0.25);
  expect(await writes()).toEqual([]);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(mix).toHaveAttribute("aria-valuenow", "0.25");
  expect(await writes()).toEqual([]);

  const preset = editor.getByRole("button", { name: /^Preset:/ });
  await preset.press("Enter");
  await editor.getByRole("option", { name: "Soft Spools", exact: true }).click();
  const tape = editor.getByRole("radio", { name: "Tape", exact: true });
  await expect(tape).toBeChecked();
  await expect(preset).toBeFocused();
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  expect(await writes()).toEqual([{ kind: "applyPreset", track: 0, insert: 1, preset: "Soft Spools" }]);

  await mix.press("End");
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toMatchObject({
    kind: "setInsert", track: 0, insert: 1,
    params: presets["Soft Spools"].map((value, index) => index === 7 ? 1 : Math.fround(value)),
  });
  await app.evaluate(() => (window as unknown as FixtureWindow).characterDelayFixture.refuseNext());
  await mix.press("Home");
  await expect(inspector.getByText("Fixture refused the insert change.", { exact: true })).toBeVisible();
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(mix).toHaveAttribute("aria-valuenow", "0.25");
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await mix.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("Character Delay releases an old meter lease while the next editor paints its own peaks", async ({ app, mock }, info) => {
  await installMixerFixture(app, (await mock.view()).generation);
  const action = (name: "holdMeter" | "releaseMeter") =>
    app.evaluate(name => (window as unknown as FixtureWindow).characterDelayFixture[name](), name);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Character Delay", exact: true });
  const edit = inspector.getByRole("region", { name: "Character Delay", exact: true });
  const input = edit.getByRole("meter", { name: "Input peak" });
  const output = edit.getByRole("meter", { name: "Output peak" });
  await open.nth(0).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-6 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-12 dB");
  const reads = () => mock.calls("mixer_insert_meter");
  const first = (await reads()).find(({ args }) => args.active === true && args.insert === 1)?.args;
  expect(first).toHaveProperty("lease");
  await action("holdMeter");
  await expect.poll(() => app.evaluate(() => (window as unknown as FixtureWindow).characterDelayFixture.meterHeld)).toBe(true);
  await inspector.getByRole("button", { name: "Close insert editor" }).click();
  await open.nth(1).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await action("releaseMeter");
  await expect.poll(async () => (await reads()).some(({ args }) =>
    args.active === false && args.insert === 1 && args.lease === first?.lease,
  )).toBe(true);
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await app.evaluate(async () => { await document.fonts.ready; });
  const overlap = await edit.locator(".character-delay__axis").evaluateAll(axes =>
    axes.some(axis => {
      const labels = Array.from(axis.children).filter(label => label.getClientRects().length > 0);
      return labels.slice(1).some((label, index) =>
        label.getBoundingClientRect().left < labels[index].getBoundingClientRect().right,
      );
    }),
  );
  expect(overlap).toBe(false);
  const plot = edit.getByRole("figure", { name: "Echo timeline" });
  await expect(plot).toBeVisible();
  // Keep the compact width while giving the scrolling Mixer enough height to capture the plot and meters.
  await app.setViewportSize({ width: 900, height: 1000 });
  const audioNotice = app.locator(".toast").filter({ hasText: "no audio device" });
  if (await audioNotice.isVisible()) await audioNotice.getByRole("button", { name: "Dismiss" }).click();
  await edit.locator(".insert-editor-display").screenshot({ path: info.outputPath("character-delay-mixer.png"), scale: "css" });
});
