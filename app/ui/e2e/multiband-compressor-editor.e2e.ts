import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import type { MixerEdit, MixerEditReply, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import { project, soundsFor, test as mixerTest } from "./fixture";
import { PROD_URL } from "./ports";

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
const presets = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets;

test("Multiband edits only the focused band and rejects edits without a usable bank", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const response = await page.goto("/src/devices/multiband-compressor/fixture.html");
  expect(response?.ok()).toBe(true);

  const band = page.getByRole("radiogroup", { name: "Band to edit" });
  const gain = page.getByRole("slider", { name: "Low Gain" });
  const writes = page.getByLabel("Host writes");
  const picker = page.getByRole("button", { name: /^Factory preset:/ });
  const hold = page.getByRole("button", { name: "Hold host" });
  const init = params.ott.map(param => param.default);
  const edited = params.ott.map(param => param.id === "low_gain" ? param.max : param.default);

  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(init));
  await band.getByRole("radio", { name: "Mid" }).press("ArrowLeft");
  await expect(band.getByRole("radio", { name: "Low" })).toBeFocused();
  await expect(gain).toHaveAttribute("aria-valuenow", "0");

  await gain.scrollIntoViewIfNeeded();
  const bounds = await gain.boundingBox();
  if (!bounds) throw new Error("Low Gain knob is outside the viewport");
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 24);
  await expect(gain).not.toHaveAttribute("aria-valuenow", "0");
  await expect(writes).toHaveText("0");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(gain).toHaveAttribute("aria-valuenow", "0");
  await expect(writes).toHaveText("0");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(init));

  await gain.press("End");
  await expect(writes).toHaveText("1");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(edited));
  await band.getByRole("radio", { name: "Low" }).press("End");
  const highGain = page.getByRole("slider", { name: "High Gain" });
  await expect(highGain).toHaveAttribute("aria-valuenow", "0");

  await hold.click();
  await expect(picker).toBeDisabled();
  await expect(highGain).toBeDisabled();
  await highGain.press("End");
  await expect(highGain).toBeFocused();
  await expect(writes).toHaveText("1");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(edited));
  await hold.click();

  await picker.press("Enter");
  await page.getByRole("option", { name: "Air Bloom" }).click();
  await expect(writes).toHaveText("2");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(presets.ott["Air Bloom"]));

  await page.getByRole("button", { name: "Malformed bank" }).click();
  await expect(page.getByRole("status", { name: "", exact: true })).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(picker).toHaveCount(0);
  await expect(writes).toHaveText("2");
});

type MixerControls = {
  holdDetail: () => void;
  releaseDetail: () => void;
  refuseNext: () => void;
};

type MixerWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: {
    view: () => { generation: number };
    calls: { cmd: string; args: Record<string, unknown>; at: number }[];
    emit: (name: string, payload: unknown) => void;
  };
  __multibandMixer: MixerControls;
};

const nativeInit = params.ott.map(param => param.default);
const asymmetric = [0.375, 0.4375, 0.8125, 0.625, 1.25, -2.5, 3.75, 181, 9821, -3.25, 2.125,
  0.125, 0.375, 0.875, 0.25, 0.5, 0.75];

async function installMixer(page: Page) {
  // Exercise the Workspace and checked mixer host with a silent native IPC stand-in.
  await page.evaluate(({ init, asymmetric, presets }) => {
    const fixture = window as unknown as MixerWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const mock = fixture.__grooviqMock;
    const invoke = shell.invoke.bind(shell);
    const track = { id: 3, name: "Drums Bus", output: 0, level: { db: 0 }, pan: 0, mute: false, solo: false };
    let inserts: MixerSnapshot["mixer"]["tracks"][number]["inserts"] = [
      { id: 7, device: "ott", params: asymmetric, preset: null, seed: "0", bypass: false },
    ];
    let revision = 0;
    let nextInsertId = 8;
    let refuse = false;
    let detailHold: Promise<void> | undefined;
    let releaseDetail: (() => void) | undefined;
    fixture.__multibandMixer = {
      holdDetail: () => { detailHold = new Promise<void>(resolve => { releaseDetail = resolve; }); },
      releaseDetail: () => { releaseDetail?.(); detailHold = undefined; },
      refuseNext: () => { refuse = true; },
    };
    const state = (): MixerSnapshot => ({
      generation: mock.view().generation, revision,
      routeInputs: [{ track: 0, from: [3] }, { track: 3, from: [] }],
      mixer: {
        mode: "routed",
        tracks: [{ ...track, id: 0, name: "Master", output: null, inserts: [] }, { ...track, inserts }],
        sends: [], sidechains: [], sources: [], nextTrackId: 4, nextInsertId, nextSendId: 1,
      },
      sources: [], effects: ["ott"], unsupported: {},
    });
    shell.invoke = async (command, args = {}, options) => {
      if (command === "audio_outputs") {
        return [{ id: "null", name: "Silent (QA mode)", kind: "headphones", isDefault: true, current: true, sampleRate: 16_000 }];
      }
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      mock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_meter") return null;
      if (command === "mixer_view") return state();
      if (command === "mixer_insert_detail") {
        const slot = inserts.find(({ id }) => id === args.insert);
        if (!slot || args.track !== track.id || args.generation !== state().generation || args.revision !== revision) {
          throw new Error("Unbound insert detail request");
        }
        const detail: MixerInsertDetail = {
          generation: state().generation, revision, track: track.id, insert: slot.id, effectId: slot.device,
          active: !slot.bypass, params: slot.params, preset: slot.preset, factoryPresets: Object.keys(presets),
        };
        await detailHold;
        return { status: "applied", detail };
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer command: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (request.generation !== state().generation || request.revision !== revision
        || !("track" in edit) || edit.track !== track.id) throw new Error("Unbound mixer edit");
      if (refuse) {
        refuse = false;
        return { status: "refused", state: state(), message: "Multiband edit refused.", changed: false, createdIds: [] };
      }
      const createdIds: MixerEditReply["createdIds"][number][] = [];
      if (edit.kind === "addInsert") {
        if (edit.effectId !== "ott" || edit.index !== inserts.length) throw new Error("Unexpected insert placement");
        const id = nextInsertId++;
        inserts = [...inserts, { id, device: edit.effectId, params: init, preset: null, seed: "1", bypass: false }];
        createdIds.push({ kind: "insert", id });
      } else {
        if (!("insert" in edit) || !inserts.some(({ id }) => id === edit.insert)) throw new Error("Unbound insert write");
        if (edit.kind === "setInsertBypass") {
          inserts = inserts.map(slot => slot.id === edit.insert ? { ...slot, bypass: edit.bypass } : slot);
        } else if (edit.kind === "setInsert" || edit.kind === "applyPreset") {
          const values = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
          if (values?.length !== 17) throw new Error("Multiband requires a complete bank");
          inserts = inserts.map(slot => slot.id === edit.insert
            ? { ...slot, params: values.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null } : slot);
        } else {
          throw new Error(`Unexpected mixer edit: ${edit.kind}`);
        }
      }
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds, message: null };
    };
    mock.emit("audio-event", { id: 100, kind: "switched", message: "Silent output changed." });
  }, { init: nativeInit, asymmetric, presets: presets.ott });
}

async function startDrag(page: Page, knob: Locator, distance: number) {
  await knob.scrollIntoViewIfNeeded();
  const box = await knob.boundingBox();
  if (!box) throw new Error("Expected a visible knob");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - distance, { steps: 3 });
}

mixerTest.describe("Multiband in the production Mixer", () => {
  mixerTest.use({ baseURL: PROD_URL, seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) } });

  mixerTest("uses the checked insert bank for defaults, edits, presets and owner changes", async ({ app, mock }) => {
    await installMixer(app);
    const control = (action: keyof MixerControls) =>
      app.evaluate(action => (window as unknown as MixerWindow).__multibandMixer[action](), action);
    const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);

    await app.getByRole("button", { name: "Mixer", exact: true }).click();
    await app.getByRole("button", { name: "Drums Bus", exact: true }).click();
    const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
    const opener = inspector.getByRole("button", { name: "Open Multiband Compressor", exact: true });
    const editor = inspector.getByRole("region", { name: "Multiband Compressor", exact: true });
    const close = inspector.getByRole("button", { name: "Close insert editor" });
    const band = editor.getByRole("radiogroup", { name: "Band to edit" });
    const lowGain = editor.getByRole("slider", { name: "Low Gain" });
    const midGain = editor.getByRole("slider", { name: "Mid Gain" });
    const depth = editor.getByRole("slider", { name: "Depth" });
    const picker = editor.getByRole("button", { name: /^Factory preset:/ });

    await inspector.getByRole("button", { name: /^Insert chain:/ }).press("Enter");
    await inspector.getByRole("option", { name: "Multiband Compressor" }).click();
    await expect(opener).toHaveCount(2);
    await opener.last().press("Enter");
    await expect(close).toBeFocused();
    await expect(depth).toHaveAttribute("aria-valuenow", "0.5");
    await expect(depth).toBeEnabled();
    await depth.dblclick();
    expect(await writes()).toEqual([{ kind: "addInsert", track: 3, index: 1, effectId: "ott" }]);
    await depth.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(opener.last()).toBeFocused();

    await opener.first().press("Enter");
    await expect(depth).toHaveAttribute("aria-valuenow", "0.375");
    await expect(editor.getByText("Drums Bus", { exact: true })).toBeVisible();
    await expect(editor.getByText(/Estimated at 16 kHz.*7,200 Hz/)).toBeVisible();
    await expect(editor.getByRole("slider", { name: "Mid / High" })).toHaveAttribute("aria-valuenow", "9821");
    await expect(midGain).toHaveAttribute("aria-valuenow", "-2.5");
    await band.getByRole("radio", { name: "Mid" }).press("ArrowLeft");
    await expect(band.getByRole("radio", { name: "Low" })).toBeFocused();
    await expect(midGain).toHaveCount(0);
    await expect(editor.getByRole("img", { name: /^Low band static transfer/ })).toBeVisible();

    await control("holdDetail");
    await startDrag(app, lowGain, 36);
    await expect.poll(async () => Number(await lowGain.getAttribute("aria-valuenow"))).toBeCloseTo(6.05, 1);
    expect(await writes()).toHaveLength(1);
    await app.mouse.up();
    await expect.poll(writes).toHaveLength(2);
    const checkedWrite = (await writes())[1];
    expect(checkedWrite).toEqual({ kind: "setInsert", track: 3, insert: 7,
      params: asymmetric.map((value, index) => index === 4 ? expect.closeTo(6.05, 1) : value) });
    await expect(lowGain).toBeDisabled();
    await expect(picker).toBeDisabled();
    await expect(lowGain).toBeFocused();
    const shown = await lowGain.getAttribute("aria-valuenow");
    if (shown === null) throw new Error("Missing submitted gain");
    await lowGain.press("Home");
    await expect(lowGain).toHaveAttribute("aria-valuenow", shown);
    expect(await writes()).toHaveLength(2);
    await control("releaseDetail");
    await expect(lowGain).toBeEnabled();
    await expect(lowGain).toBeFocused();
    await expect(lowGain).toHaveAttribute("aria-valuenow", shown);

    await control("refuseNext");
    await lowGain.press("Home");
    await expect(inspector.getByRole("status").filter({ hasText: "Multiband edit refused." })).toBeVisible();
    await expect(lowGain).toHaveAttribute("aria-valuenow", shown);
    expect(await writes()).toHaveLength(3);

    await startDrag(app, lowGain, -36);
    await expect(lowGain).not.toHaveAttribute("aria-valuenow", shown);
    await app.keyboard.press("Escape");
    await app.mouse.up();
    await expect(lowGain).toHaveAttribute("aria-valuenow", shown);
    expect(await writes()).toHaveLength(3);

    // Revalidate the bank during pointer capture without blurring the knob first.
    await control("holdDetail");
    await startDrag(app, lowGain, -36);
    await expect(lowGain).not.toHaveAttribute("aria-valuenow", shown);
    const bypass = inspector.getByRole("switch", { name: "On", exact: true }).first();
    await bypass.evaluate((button: HTMLButtonElement) => button.click());
    await expect(lowGain).toBeDisabled();
    await expect(lowGain).toBeFocused();
    await expect(lowGain).toHaveAttribute("aria-valuenow", shown);
    await app.mouse.up();
    await control("releaseDetail");
    await expect(lowGain).toBeEnabled();
    await expect(bypass).not.toBeChecked();
    expect((await writes()).slice(3)).toEqual([{ kind: "setInsertBypass", track: 3, insert: 7, bypass: true }]);

    await picker.press("Enter");
    await editor.getByRole("option", { name: "Air Bloom" }).click();
    await expect(depth).toHaveAttribute("aria-valuenow", "0.5");
    await expect(lowGain).toHaveAttribute("aria-valuenow", "0");
    await expect(picker).toBeEnabled();
    await expect(picker).toBeFocused();
    await expect(bypass).not.toBeChecked();
    expect((await writes()).slice(4)).toEqual([{ kind: "applyPreset", track: 3, insert: 7, preset: "Air Bloom" }]);
    await band.getByRole("radio", { name: "Low" }).press("End");
    await expect(editor.getByRole("slider", { name: "High Gain" })).toHaveAttribute("aria-valuenow", "3");
    await close.press("Enter");
    await expect(editor).toHaveCount(0);
    await expect(opener.first()).toBeFocused();
  });
});
