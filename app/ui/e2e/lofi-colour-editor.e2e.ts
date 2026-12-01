import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import { expect, project, soundsFor, test } from "./fixture";
import { PROD_URL } from "./ports";

const factory = JSON.parse(readFileSync(new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8")) as typeof effectPresets;
const INIT = [0, 0, 0, 0, 0, 0, 0, 1];
const BLEND = [0.625, 0.25, 0.75, 0.5, 0.25, 0.125, 0.5, 1.3125];
type Signal = "live" | "quiet" | "idle" | "frozen" | "foreign";
type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { view: () => { generation: number }; calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  __lofi: {
    signal: (mode: Signal) => void;
    holdDetail: () => void;
    releaseDetail: () => void;
    refuseNext: () => void;
    holdMeter: () => void;
    releaseMeter: () => void;
  };
};

async function installMixer(page: Page) {
  await page.evaluate(({ bank, presets, init }) => {
    const fixture = window as unknown as FixtureWindow;
    const mock = fixture.__grooviqMock;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let params = bank;
    let preset: string | null = null;
    let bypass = false;
    let revision = 0;
    let frame = 0;
    let mode: Signal = "idle";
    let refuse = false;
    let detailHold: Promise<void> | undefined;
    let releaseDetail: (() => void) | undefined;
    let meterHold: Promise<void> | undefined;
    let releaseMeter: (() => void) | undefined;
    fixture.__lofi = {
      signal: (next) => { mode = next; },
      holdDetail: () => { detailHold = new Promise<void>(resolve => { releaseDetail = resolve; }); },
      releaseDetail: () => { releaseDetail?.(); detailHold = undefined; },
      refuseNext: () => { refuse = true; },
      holdMeter: () => { meterHold = new Promise<void>(resolve => { releaseMeter = resolve; }); },
      releaseMeter: () => { releaseMeter?.(); meterHold = undefined; },
    };
    const state = (): MixerSnapshot => ({
      generation: mock.view().generation, revision,
      routeInputs: [{ track: 0, from: [] }],
      mixer: {
        mode: "routed",
        tracks: [{
          id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
          inserts: [{ id: 7, device: "lofi_colour", seed: "3", params, preset, bypass }],
        }],
        sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 8, nextSendId: 1,
      },
      sources: [], effects: ["lofi_colour"], unsupported: {},
    });
    shell.invoke = async (command, args = {}, options) => {
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      mock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_view") return state();
      if (command === "mixer_meter") return null;
      if (command === "mixer_insert_meter" && !args.active) return null;
      if (command === "mixer_insert_detail" || command === "mixer_insert_meter") {
        const { generation, revision: requested, track, insert, lease } = args;
        if (generation !== state().generation || requested !== revision || track !== 0 || insert !== 7) {
          throw new Error("Unbound insert read");
        }
        if (command === "mixer_insert_detail") {
          const detail: MixerInsertDetail = {
            generation, revision, track, insert, effectId: "lofi_colour",
            active: !bypass, params, preset, factoryPresets: Object.keys(presets),
          };
          await detailHold;
          return { status: "applied", detail };
        }
        if (mode !== "frozen") frame += 2400;
        const peak = mode === "idle" ? 0 : mode === "quiet" ? 10 ** (-30 / 20) : 0.5;
        const before = mode === "quiet" ? peak / 2 : peak;
        const after = mode === "quiet" ? peak : peak / 2;
        const capture = {
          generation, revision, track, insert: mode === "foreign" ? 8 : insert, lease,
          frames: String(frame), mixRevision: String(revision), before: [before, before / 2], after: [after, after / 2],
        };
        await meterHold;
        return capture;
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer command: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (request.generation !== state().generation || request.revision !== revision
        || !("insert" in edit) || edit.track !== 0 || edit.insert !== 7) throw new Error("Unbound insert write");
      if (refuse) {
        refuse = false;
        return { status: "refused", state: state(), message: "Lo-fi edit refused.", changed: false, createdIds: [] };
      }
      if (edit.kind === "setInsertBypass") {
        bypass = edit.bypass;
      } else if (edit.kind === "setInsert" || edit.kind === "applyPreset") {
        const values = edit.kind === "setInsert" ? edit.params
          : edit.preset === "Init" ? init : presets[edit.preset as keyof typeof presets];
        if (values?.length !== 8) throw new Error("Lo-fi Colour requires a complete bank");
        params = values.map(Math.fround);
        preset = edit.kind === "applyPreset" ? edit.preset : null;
      } else {
        throw new Error(`Unexpected mixer edit: ${edit.kind}`);
      }
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { bank: BLEND, presets: factory.lofi_colour, init: INIT });
}

test.use({ baseURL: PROD_URL, seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) },
  viewport: { width: 900, height: 900 }, reducedMotion: "no-preference" });

test("Lo-fi Colour preserves a stored bed blend through checked edits and retires its meter", async ({ app, mock }, info) => {
  await installMixer(app);
  const control = (action: Exclude<keyof FixtureWindow["__lofi"], "signal">) =>
    app.evaluate(action => (window as unknown as FixtureWindow).__lofi[action](), action);
  const signal = (mode: Signal) => app.evaluate(mode => (window as unknown as FixtureWindow).__lofi.signal(mode), mode);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  const meterCalls = async () => (await mock.calls("mixer_insert_meter")).map(({ args }) => args);
  const lease = async () => (await meterCalls()).filter(call => call.active).at(-1)?.lease;
  const closed = (lease: unknown) => expect.poll(async () => (await meterCalls()).some(call => call.lease === lease && !call.active)).toBe(true);

  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Lo-fi Colour", exact: true });
  const close = inspector.getByRole("button", { name: "Close insert editor" });
  await expect(open).toBeVisible();
  expect(await meterCalls()).toHaveLength(0);
  await open.press("Enter");
  await expect(close).toBeFocused();
  const editor = inspector.getByRole("region", { name: "Lo-fi Colour", exact: true });
  const magnitude = editor.getByRole("slider", { name: "Magnitude" });
  const noise = editor.getByRole("radiogroup", { name: "Noise type" });
  const picker = editor.getByRole("button", { name: /^Factory preset:/ });
  const plot = editor.getByRole("img", { name: /^Modeled wow/ });
  const wowTrace = plot.locator("polyline.lofi-wow");
  const peakMeter = editor.getByRole("meter", { name: "Insert peak activity" });
  const status = editor.getByRole("status");
  await expect(noise).toHaveAccessibleDescription("Blend · Tape 69%, Hum 31%");
  await expect(noise.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(status).toHaveText("Live signal idle");
  await expect(peakMeter).toHaveCount(0);
  const firstLease = await lease();
  const initialWow = await wowTrace.getAttribute("points");

  await signal("live");
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");
  await expect(peakMeter).toHaveAttribute("aria-valuetext", "-6 dBFS");
  await signal("quiet");
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-30");
  expect(await peakMeter.evaluate((meter) => new DOMMatrix(getComputedStyle(meter, "::before").transform).a)).toBeCloseTo(0.5);
  await expect(wowTrace).toHaveAttribute("points", initialWow ?? "");
  await app.emulateMedia({ reducedMotion: "reduce" });
  await expect(peakMeter).toHaveCount(0);
  await expect(plot).toBeVisible();
  await expect(status).toHaveText("Live signal");
  await plot.screenshot({ path: info.outputPath("lofi-colour-motion.png"), scale: "css" });
  await app.emulateMedia({ reducedMotion: "no-preference" });
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-30");

  await signal("frozen");
  await expect(status).toHaveText("Live activity unavailable");
  await expect(peakMeter).toHaveCount(0);
  await signal("live");
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");
  await signal("foreign");
  await expect(peakMeter).toHaveCount(0);
  await signal("live");
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");

  await control("holdDetail");
  await magnitude.press("End");
  await expect(magnitude).toHaveAttribute("aria-valuenow", "1");
  await expect(magnitude).toBeDisabled();
  await expect(magnitude).toBeFocused();
  await closed(firstLease);
  await expect(peakMeter).toHaveCount(0);
  await magnitude.press("Home");
  expect(await writes()).toEqual([{ kind: "setInsert", track: 0, insert: 7, params: [1, ...BLEND.slice(1)] }]);
  await control("releaseDetail");
  await expect(magnitude).toBeEnabled();
  await expect(magnitude).toBeFocused();
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");

  await control("refuseNext");
  await magnitude.press("Home");
  await expect(inspector.getByRole("status").filter({ hasText: "Lo-fi edit refused." })).toBeVisible();
  await expect(magnitude).toHaveAttribute("aria-valuenow", "1");
  await expect(magnitude).toBeEnabled();

  // Selecting the roving Tape anchor explicitly replaces the fractional value.
  await noise.getByRole("radio", { name: "Tape" }).press("Space");
  await expect(noise.getByRole("radio", { name: "Tape" })).toBeChecked();
  await expect(magnitude).toBeEnabled();
  expect((await writes())[2]).toEqual({ kind: "setInsert", track: 0, insert: 7, params: [1, ...BLEND.slice(1, -1), 1] });
  await picker.press("Enter");
  await editor.getByRole("option", { name: "Small Hours" }).click();
  await expect(noise.getByRole("radio", { name: "Hum" })).toBeChecked();
  await expect(magnitude).toHaveAttribute("aria-valuenow", "0.6");
  await expect(magnitude).toBeEnabled();
  expect((await writes())[3]).toEqual({ kind: "applyPreset", track: 0, insert: 7, preset: "Small Hours" });

  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");
  const presetWow = await wowTrace.getAttribute("points");
  const presetLease = await lease();
  const bypass = inspector.getByRole("switch", { name: "On", exact: true });
  await bypass.click();
  await expect(status).toHaveText("Insert bypassed");
  await expect(peakMeter).toHaveCount(0);
  await closed(presetLease);
  await expect(bypass).toBeEnabled();
  await expect(magnitude).toHaveAttribute("aria-valuenow", "0.6");
  await expect(noise.getByRole("radio", { name: "Hum" })).toBeChecked();
  await expect(wowTrace).not.toHaveAttribute("points", presetWow ?? "");
  const bypassedWow = await wowTrace.getAttribute("points");
  await bypass.click();
  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");
  await expect(wowTrace).toHaveAttribute("points", presetWow ?? "");
  expect((await writes()).slice(4)).toEqual([
    { kind: "setInsertBypass", track: 0, insert: 7, bypass: true },
    { kind: "setInsertBypass", track: 0, insert: 7, bypass: false },
  ]);

  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(magnitude).toHaveAttribute("aria-valuenow", "0");
  await expect(noise.getByRole("radio", { name: "Tape" })).toBeChecked();
  await expect(magnitude).toBeEnabled();
  await expect(wowTrace).toHaveAttribute("points", bypassedWow ?? "");
  await magnitude.press("Home");
  expect((await writes()).slice(6)).toEqual([{ kind: "applyPreset", track: 0, insert: 7, preset: "Init" }]);

  await expect(peakMeter).toHaveAttribute("aria-valuenow", "-6");
  const lastLease = await lease();
  await control("holdMeter");
  await expect(status).toHaveText("Live activity unavailable");
  const stoppedAt = (await meterCalls()).length;
  await magnitude.press("Escape");
  await expect(open).toBeFocused();
  await expect(editor).toHaveCount(0);
  expect(await meterCalls()).toHaveLength(stoppedAt);
  await control("releaseMeter");
  await closed(lastLease);
  expect((await meterCalls()).filter(call => call.lease === lastLease && !call.active)).toHaveLength(1);
});
