import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, project, soundsFor, test } from "./fixture";
import { PROD_URL } from "./ports";

const presets = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets;

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: {
    view: () => { generation: number };
    calls: { cmd: string; args: Record<string, unknown>; at: number }[];
    emit: (name: string, payload: unknown) => void;
  };
  __fattenerMixer: { holdDetail: () => void; releaseDetail: () => void; refuseNext: () => void };
};

async function installMixer(page: Page) {
  await page.evaluate((presets) => {
    const { __TAURI_INTERNALS__: shell, __grooviqMock: mock } = window as unknown as FixtureWindow;
    const invoke = shell.invoke.bind(shell);
    const track = { id: 3, name: "Percussion Bus", output: 0, level: { db: 0 }, pan: 0, mute: false, solo: false };
    let inserts: MixerSnapshot["mixer"]["tracks"][number]["inserts"] = [
      { id: 7, device: "fattener", params: [0, 0], preset: null, seed: "0", bypass: false },
      { id: 9, device: "fattener", params: [0.125, -0.625], preset: null, seed: "1", bypass: false },
    ];
    let revision = 0;
    let refuse = false;
    let heldDetail: Promise<void> | undefined;
    let releaseDetail: (() => void) | undefined;
    (window as unknown as FixtureWindow).__fattenerMixer = {
      holdDetail: () => { heldDetail = new Promise<void>((resolve) => { releaseDetail = resolve; }); },
      releaseDetail: () => { releaseDetail?.(); heldDetail = undefined; },
      refuseNext: () => { refuse = true; },
    };
    const state = (): MixerSnapshot => ({
      generation: mock.view().generation, revision,
      routeInputs: [{ track: 0, from: [3] }, { track: 3, from: [] }],
      mixer: {
        mode: "routed",
        tracks: [{ ...track, id: 0, name: "Master", output: null, inserts: [] }, { ...track, inserts }],
        sends: [], sidechains: [], sources: [], nextTrackId: 4, nextInsertId: 10, nextSendId: 1,
      },
      sources: [], effects: ["fattener"], unsupported: {},
    });
    shell.invoke = async (command, args = {}, options) => {
      if (command === "audio_outputs") {
        return [{ id: "null", name: "Silent (QA mode)", kind: "headphones", isDefault: true, current: true, sampleRate: 24000 }];
      }
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      mock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_meter") return null;
      if (command === "mixer_view") return state();
      const slot = inserts.find(({ id }) => id === args.insert);
      if (command === "mixer_insert_detail") {
        if (!slot || args.track !== track.id || args.generation !== state().generation || args.revision !== revision) {
          throw new Error("Unbound insert detail request");
        }
        const detail: MixerInsertDetail = {
          generation: state().generation, revision, track: track.id, insert: slot.id, effectId: slot.device,
          active: !slot.bypass, params: slot.params, preset: slot.preset, factoryPresets: Object.keys(presets),
        };
        await heldDetail;
        return { status: "applied", detail };
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer command: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (request.generation !== state().generation || request.revision !== revision || !("insert" in edit)
        || edit.track !== track.id || !inserts.some(({ id }) => id === edit.insert)) {
        throw new Error("Unbound insert write");
      }
      if (refuse) {
        refuse = false;
        return { status: "refused", state: state(), message: "Fattener edit refused.", changed: false, createdIds: [] };
      }
      if (edit.kind === "setInsertBypass") {
        inserts = inserts.map((entry) => entry.id === edit.insert ? { ...entry, bypass: edit.bypass } : entry);
      } else if (edit.kind === "setInsert" || edit.kind === "applyPreset") {
        const params = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
        if (params?.length !== 2) throw new Error("Fattener requires a complete bank");
        inserts = inserts.map((entry) => entry.id === edit.insert
          ? { ...entry, params: params.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null }
          : entry);
      } else {
        throw new Error(`Unexpected mixer edit: ${edit.kind}`);
      }
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
    mock.emit("audio-event", { id: 100, kind: "switched", message: "Silent output changed." });
  }, presets.fattener);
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

test.use({ baseURL: PROD_URL, seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) } });

test("Fattener uses the checked mixer bank across gestures, readback and owner changes", async ({ app, mock }) => {
  await installMixer(app);
  const fixture = (action: keyof FixtureWindow["__fattenerMixer"]) =>
    app.evaluate((action) => (window as unknown as FixtureWindow).__fattenerMixer[action](), action);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  await app.getByRole("button", { name: "Percussion Bus", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Fattener", exact: true });
  const editor = inspector.getByRole("region", { name: "Fattener", exact: true });
  const amount = editor.getByRole("slider", { name: "Amount" });
  const colour = editor.getByRole("slider", { name: "Colour" });
  const picker = editor.getByRole("button", { name: /^Factory preset:/ });
  const close = inspector.getByRole("button", { name: "Close insert editor" });

  await open.first().press("Enter");
  await expect(close).toBeFocused();
  await expect(amount).toHaveAttribute("aria-valuenow", "0");
  await expect(colour).toHaveAttribute("aria-valuenow", "0");
  await expect(editor.getByText("Percussion Bus", { exact: true })).toBeVisible();
  await expect(editor.getByRole("img").getByText("12k", { exact: true })).toBeVisible();
  await amount.press("Home");
  await colour.dblclick();
  expect(await writes()).toEqual([]);

  await picker.press("Enter");
  await app.keyboard.press("B");
  await app.keyboard.press("Enter");
  await expect(amount).toHaveAttribute("aria-valuenow", "0.7");
  await expect(colour).toHaveAttribute("aria-valuenow", "0.65");
  await expect(picker).toBeFocused();
  await expect(picker).toBeEnabled();
  await picker.press("Enter");
  await app.keyboard.press("Enter");
  expect(await writes()).toEqual([{ kind: "applyPreset", track: 3, insert: 7, preset: "Bright Edge" }]);

  await fixture("holdDetail");
  await startDrag(app, amount, 36);
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");
  expect(await writes()).toHaveLength(1);
  await app.mouse.up();
  await expect.poll(writes).toHaveLength(2);
  expect((await writes())[1]).toEqual({ kind: "setInsert", track: 3, insert: 7, params: [expect.closeTo(0.9, 2), Math.fround(0.65)] });
  await expect(amount).toBeDisabled();
  await expect(picker).toBeDisabled();
  await amount.press("Home");
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");
  expect(await writes()).toHaveLength(2);
  await fixture("releaseDetail");
  await expect(amount).toBeEnabled();
  await expect(amount).toBeFocused();
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");

  await fixture("refuseNext");
  await amount.press("Home");
  await expect(inspector.getByRole("status").filter({ hasText: "Fattener edit refused." })).toBeVisible();
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");
  await expect(amount).toBeFocused();

  await startDrag(app, amount, -36);
  await expect(amount).toHaveAttribute("aria-valuetext", "70%");
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");
  expect(await writes()).toHaveLength(3);

  // An Inspector edit revalidates the checked bank while the pointer still owns its draft.
  await fixture("holdDetail");
  await startDrag(app, amount, -36);
  await expect(amount).toHaveAttribute("aria-valuetext", "70%");
  await inspector.getByRole("switch", { name: "On", exact: true }).first()
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(amount).toHaveAttribute("aria-valuetext", "90%");
  await expect(amount).toBeDisabled();
  await expect(amount).toBeFocused();
  await app.mouse.up();
  await fixture("releaseDetail");
  await expect(amount).toBeEnabled();
  await expect(editor.getByRole("img")).toHaveAccessibleName("Colour tilt preview. Flat");
  expect((await writes()).slice(3)).toEqual([{ kind: "setInsertBypass", track: 3, insert: 7, bypass: true }]);

  await amount.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open.first()).toBeFocused();
  await open.last().press("Enter");
  await expect(amount).toHaveAttribute("aria-valuenow", "0.125");
  await colour.press("End");
  await expect(colour).toHaveAttribute("aria-valuenow", "1");
  await expect(amount).toBeEnabled();
  expect((await writes())[4]).toEqual({ kind: "setInsert", track: 3, insert: 9, params: [0.125, 1] });
  await colour.dblclick();
  await expect(colour).toHaveAttribute("aria-valuenow", "0");
  await expect(amount).toBeEnabled();
  expect((await writes())[5]).toEqual({ kind: "setInsert", track: 3, insert: 9, params: [0.125, 0] });

  await startDrag(app, amount, 36);
  await expect.poll(async () => Number(await amount.getAttribute("aria-valuenow"))).toBeCloseTo(0.325, 2);
  await close.press("Enter");
  await expect(editor).toHaveCount(0);
  await app.mouse.up();
  await expect(open.last()).toBeFocused();
  expect(await writes()).toHaveLength(6);
  await open.last().press("Enter");
  await expect(amount).toHaveAttribute("aria-valuenow", "0.125");
});
