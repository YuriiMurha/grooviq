import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import { expect, test } from "./fixture";
import { PROD_URL } from "./ports";

const presets = (JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets).saturation;
const fractional = [1.49, 5.125, -0.1625, 2.75, 43.125, 15752.75, 0.375, 0.6325, -0.625].map(Math.fround);

type MeterMode = "live" | "empty" | "frozen" | "stale";

type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  saturationFixture: { holdRefusal: () => void; releaseRefusal: () => void; setMeter: (mode: MeterMode) => void };
};

async function installMixerFixture(page: Page, generation: number) {
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "saturation", params: fractional, preset: null, seed: "0", bypass: false },
          { id: 2, device: "saturation", params: presets.Init, preset: null, seed: "1", bypass: false },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["saturation"], unsupported: {},
  };
  // Exercise the production Mixer, substituting only its native IPC.
  await page.evaluate(({ snapshot, presets }) => {
    const fixture = window as unknown as FixtureWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let revision = snapshot.revision;
    let inserts = snapshot.mixer.tracks[0].inserts;
    let frames = 0;
    let meterMode: MeterMode = "live";
    let refusal: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.saturationFixture = {
      holdRefusal: () => { refusal = new Promise<void>(resolve => { release = resolve; }); },
      releaseRefusal: () => { release?.(); },
      setMeter: mode => { meterMode = mode; },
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
        const { generation, revision: requestedRevision, track, insert, lease, active } = args;
        const slot = inserts.find(({ id }) => id === insert);
        if (!active || meterMode === "empty" || !slot || track !== 0
          || generation !== snapshot.generation || requestedRevision !== revision) return null;
        if (meterMode !== "frozen") frames += 2400;
        const before = insert === 1 ? [0.01, 0.1] : [0.2, 0.01];
        return {
          generation, track, insert, lease, revision: meterMode === "stale" ? revision + 1 : revision,
          mixRevision: String(revision), frames: String(frames), before,
          after: slot.bypass ? before : [0.5, 0.125],
        };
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
        || (edit.kind !== "setInsert" && edit.kind !== "applyPreset" && edit.kind !== "setInsertBypass")
        || edit.track !== 0 || !inserts.some(({ id }) => id === edit.insert)) {
        throw new Error("Stale or unexpected insert edit");
      }
      if (refusal) {
        const response = refusal;
        refusal = undefined;
        await response;
        return { status: "refused", state: state(), message: "Fixture refused the insert change.", changed: false, createdIds: [] };
      }
      inserts = inserts.map(current => {
        if (current.id !== edit.insert) return current;
        if (edit.kind === "setInsertBypass") return { ...current, bypass: edit.bypass };
        const params = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
        if (params?.length !== 9) throw new Error("Saturation requires a full parameter bank");
        return { ...current, params: params.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null };
      });
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { snapshot, presets });
}

async function startDrag(page: Page, knob: Locator) {
  await knob.scrollIntoViewIfNeeded();
  const bounds = await knob.boundingBox();
  if (!bounds) throw new Error("Drive control needs a rendered box");
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 28, { steps: 3 });
}

async function openMixer(app: Page, generation: number) {
  await installMixerFixture(app, generation);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Saturation", exact: true });
  const editor = inspector.getByRole("region", { name: "Saturation", exact: true });
  await open.first().press("Enter");
  await expect(inspector.getByRole("button", { name: "Close insert editor" })).toBeFocused();
  await expect(editor).toBeVisible();
  return { inspector, open, editor };
}

test.use({ baseURL: PROD_URL });

test("Saturation edits a checked bank and restores it after a cancelled or refused edit", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  const { inspector, open, editor } = await openMixer(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  const slider = (name: string) => editor.getByRole("slider", { name, exact: true });
  const drive = slider("Drive");
  const autoGain = slider("Auto Gain");
  const preset = editor.getByRole("button", { name: /^Preset:/ });
  const preview = editor.getByRole("figure", { name: "Transfer preview" });
  const curve = preview.locator(".saturation-preview-curve");
  const tape = editor.getByRole("radio", { name: "Tape", exact: true });
  const transistor = editor.getByRole("radio", { name: "Transistor", exact: true });

  await expect(tape).toBeChecked();
  await expect(drive).toHaveAttribute("aria-valuenow", "5.125");
  await expect(autoGain).toHaveAttribute("aria-valuenow", "0.375");
  await expect(slider("Mix")).toHaveAttribute("aria-valuenow", "0.6325");
  await expect(editor.getByRole("meter", { name: "Input peak" })).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  await expect(editor.getByRole("meter", { name: "Effective output peak" })).toHaveAttribute("aria-valuetext", "-6.0 dBFS");
  await captureMixer(app, editor, info.outputPath("desktop-1440x900"));

  const tapeCurve = (await curve.getAttribute("points"))!;
  await tape.press("ArrowRight");
  await expect(transistor).toBeFocused();
  await expect(transistor).toBeChecked();
  await expect(curve).not.toHaveAttribute("points", tapeCurve);
  await expect(autoGain).not.toHaveAttribute("aria-disabled", "true");
  expect(await writes()).toEqual([{
    kind: "setInsert", track: 0, insert: 1,
    params: fractional.map((value, index) => index === 0 ? 2 : value),
  }]);

  const settledCurve = (await curve.getAttribute("points"))!;
  await startDrag(app, drive);
  await expect.poll(async () => Number(await drive.getAttribute("aria-valuenow"))).toBeGreaterThan(fractional[1]);
  await expect(curve).not.toHaveAttribute("points", settledCurve);
  expect(await writes()).toHaveLength(1);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(drive).toHaveAttribute("aria-valuenow", "5.125");
  await expect(curve).toHaveAttribute("points", settledCurve);
  expect(await writes()).toHaveLength(1);

  await startDrag(app, drive);
  await app.mouse.up();
  await expect.poll(async () => (await writes()).length).toBe(2);
  const drag = (await writes())[1];
  if (drag.kind !== "setInsert") throw new Error("Expected a complete insert bank");
  expect(drag.params[1]).toBeGreaterThan(fractional[1]);
  expect(drag).toEqual({ kind: "setInsert", track: 0, insert: 1,
    params: fractional.map((value, index) => index === 0 ? 2 : index === 1 ? drag.params[1] : value),
  });
  await expect(drive).not.toHaveAttribute("aria-disabled", "true");
  const committedCurve = (await curve.getAttribute("points"))!;

  await app.evaluate(() => (window as unknown as FixtureWindow).saturationFixture.holdRefusal());
  await autoGain.press("Home");
  await expect(autoGain).toHaveAttribute("aria-valuenow", "0");
  await expect(autoGain).toHaveAttribute("aria-disabled", "true");
  await expect(editor.getByRole("img", { name: "Input peak unavailable" })).toBeVisible();
  await expect(curve).not.toHaveAttribute("points", committedCurve);
  await drive.press("End");
  expect(await writes()).toHaveLength(3);
  await app.evaluate(() => (window as unknown as FixtureWindow).saturationFixture.releaseRefusal());
  await expect(inspector.getByText("Fixture refused the insert change.")).toBeVisible();
  await expect(editor.getByRole("meter", { name: "Input peak" })).toBeVisible();
  await expect(autoGain).toHaveAttribute("aria-valuenow", "0.375");
  await expect(curve).toHaveAttribute("points", committedCurve);

  await preset.press("Enter");
  await expect(editor.getByRole("option")).toHaveText(Object.keys(presets));
  await editor.getByRole("option", { name: "Soft spool", exact: true }).click();
  await expect(preset).toBeFocused();
  await expect(preset).toHaveAccessibleName("Preset: Soft spool");
  await expect(tape).toBeChecked();
  await expect(drive).toHaveAttribute("aria-valuenow", "18");
  expect((await writes()).at(-1)).toEqual({ kind: "applyPreset", track: 0, insert: 1, preset: "Soft spool" });

  const reset = editor.getByRole("button", { name: "Reset", exact: true });
  await reset.press("Enter");
  await expect(reset).toBeFocused();
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await expect(drive).toHaveAttribute("aria-valuenow", "0");
  const allWrites = await writes();
  expect(allWrites).toHaveLength(5);
  expect(allWrites.at(-1)).toEqual({ kind: "setInsert", track: 0, insert: 1, params: presets.Init });
  await drive.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open.first()).toBeFocused();
  await open.nth(1).press("Enter");
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await expect(editor.getByRole("radio", { name: "Tube", exact: true })).toBeChecked();
  await expect(autoGain).toHaveAttribute("aria-valuenow", "1");
  expect(await writes()).toEqual(allWrites);
});

test("Saturation fits at the minimum window width and shows a unity preview on bypass", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 900, height: 720 });
  const { inspector, editor } = await openMixer(app, (await mock.view()).generation);
  const preview = editor.getByRole("figure", { name: "Transfer preview" });
  const reference = preview.locator(".saturation-preview-unity");
  const bypass = inspector.getByRole("listitem", { name: "Saturation", exact: true }).first()
    .getByRole("switch", { name: "On", exact: true });
  const input = editor.getByRole("meter", { name: "Input peak" });
  const output = editor.getByRole("meter", { name: "Effective output peak" });
  await expect(input).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  await expect(output).toHaveAttribute("aria-valuetext", "-6.0 dBFS");
  await expectCompactFit(app, editor);
  await captureMixer(app, editor, info.outputPath("narrow-900x720"));

  const active = (await preview.locator(".saturation-preview-curve").getAttribute("points"))!;
  await bypass.click();
  await expect(bypass).not.toBeChecked();
  await expect(preview.locator(".saturation-preview-bypass")).toHaveAttribute("points", (await reference.getAttribute("points"))!);
  await expect(editor.getByRole("slider", { name: "Drive" })).toHaveAttribute("aria-valuenow", "5.125");
  await expect(input).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  await expect(output).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  await expect.poll(async () => (await mock.calls("mixer_insert_meter")).some(({ args }) =>
    args.active === true && args.revision === 1 && args.track === 0 && args.insert === 1)).toBe(true);
  expect((await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit))
    .toEqual([{ kind: "setInsertBypass", track: 0, insert: 1, bypass: true }]);
  await bypass.click();
  await expect(bypass).toBeChecked();
  await expect(preview.locator(".saturation-preview-curve")).toHaveAttribute("points", active);
  await expect(output).toHaveAttribute("aria-valuetext", "-6.0 dBFS");
});

test("Saturation retires the checked peak lease when hidden, switched, or replaced", async ({ app, mock }) => {
  const { generation } = await mock.view();
  const { editor, open } = await openMixer(app, generation);
  const requests = async () => (await mock.calls("mixer_insert_meter")).map(({ args }) => args);
  const latest = async () => (await requests()).filter(({ active }) => active === true).at(-1);
  const lease = async () => String((await latest())?.lease);
  const released = async (lease: string) => {
    await expect.poll(async () => (await requests()).filter((args) => args.lease === lease && args.active === false)).toHaveLength(1);
  };
  const setMeter = (mode: MeterMode) => app.evaluate(mode =>
    (window as unknown as FixtureWindow).saturationFixture.setMeter(mode), mode);
  const setHidden = (hidden: boolean) => app.evaluate(hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  const input = editor.getByRole("meter", { name: "Input peak" });
  const unavailable = editor.getByRole("img", { name: "Input peak unavailable" });

  await expect.poll(latest).toMatchObject({ generation, revision: 0, track: 0, insert: 1 });
  await expect(input).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  for (const mode of ["empty", "stale", "frozen"] as const) {
    await setMeter(mode);
    await expect(unavailable).toBeVisible();
    await setMeter("live");
    await expect(input).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  }

  const visibleLease = await lease();
  await setHidden(true);
  await expect(unavailable).toBeVisible();
  await released(visibleLease);
  await setHidden(false);
  await expect(input).toHaveAttribute("aria-valuetext", "-20.0 dBFS");
  const resumedLease = await lease();
  expect(BigInt(resumedLease)).toBeGreaterThan(BigInt(visibleLease));

  await open.nth(1).press("Enter");
  await released(resumedLease);
  await expect.poll(latest).toMatchObject({ generation, revision: 0, track: 0, insert: 2 });
  await expect(input).toHaveAttribute("aria-valuetext", "-14.0 dBFS");

  const switchedLease = await lease();
  await app.keyboard.press("ControlOrMeta+n");
  await released(switchedLease);
  await expect(editor).toHaveCount(0);
});

async function expectCompactFit(page: Page, editor: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const clipped = await editor.evaluate(root => {
    return [root, ...root.querySelectorAll(".insert-editor-display, .insert-editor-section, .saturation-peaks, [role='radiogroup'], [role='radio'], [role='slider']")]
      .filter(element => element.scrollWidth > element.clientWidth + 1)
      .map(element => element.getAttribute("aria-label") ?? element.className);
  });
  expect(clipped).toEqual([]);
  const labels = editor.locator(".dk-label, .dk-value, [role='radio']");
  for (const label of await labels.all()) {
    const lines = await label.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    });
    expect(lines, `${await label.textContent()} fits on one line`).toBe(1);
  }
}

async function captureMixer(page: Page, editor: Locator, path: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const audioNotice = page.locator(".toast").filter({ hasText: "no audio device" });
  if (await audioNotice.isVisible()) await audioNotice.getByRole("button", { name: "Dismiss" }).click();
  await page.mouse.move(5, 5);
  const capture = async (target: Locator, name: string, block: ScrollLogicalPosition) => {
    await target.evaluate((element, align) => element.scrollIntoView({ block: align }), block);
    await page.screenshot({ path: `${path}-${name}.png`, scale: "css", animations: "disabled" });
  };
  await capture(editor.locator(".insert-editor-display"), "preview", "end");
  await capture(editor.getByRole("region", { name: "Character" }), "character", "start");
  await capture(editor.getByRole("region", { name: "Output" }), "output", "end");
}
