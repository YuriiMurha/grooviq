import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import { parseColor } from "../src/rack/palette";
import { contrastRatio } from "../src/theme/contrast";
import { themes, THEME_PREFERENCE_KEY } from "../src/theme/preference";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, project, soundsFor, test, workspaceReady } from "./fixture";
import { PROD_URL } from "./ports";

const presets = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets;

const STORED = [9.375, 4.625, 0.5, 0.45, 0.25, 0.625];
const INIT = [12, 4, 1, 0, 0, 1];
type Signal = "live" | "idle" | "frozen" | "foreign";
type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: {
    view: () => { generation: number };
    calls: { cmd: string; args: Record<string, unknown>; at: number }[];
    emit: (name: string, payload: unknown) => void;
  };
  __crusherMixer: {
    holdDetail: () => void;
    releaseDetail: () => void;
    refuseNext: () => void;
    signal: (mode: Signal) => void;
  };
};

async function installMixer(page: Page) {
  await page.evaluate(({ bank, init, presets }) => {
    const { __TAURI_INTERNALS__: shell, __grooviqMock: mock } = window as unknown as FixtureWindow;
    const invoke = shell.invoke.bind(shell);
    const track = { id: 3, name: "Resample", output: 0, level: { db: 0 }, pan: 0, mute: false, solo: false };
    let inserts: MixerSnapshot["mixer"]["tracks"][number]["inserts"] = [
      { id: 7, device: "bitcrusher", params: bank, preset: null, seed: "0", bypass: false },
    ];
    let revision = 0;
    let frames = 0;
    let mode: Signal = "idle";
    let refuse = false;
    let heldDetail: Promise<void> | undefined;
    let releaseDetail: (() => void) | undefined;
    (window as unknown as FixtureWindow).__crusherMixer = {
      holdDetail: () => { heldDetail = new Promise<void>((resolve) => { releaseDetail = resolve; }); },
      releaseDetail: () => { releaseDetail?.(); heldDetail = undefined; },
      refuseNext: () => { refuse = true; },
      signal: (next) => { mode = next; },
    };
    const state = (): MixerSnapshot => ({
      generation: mock.view().generation, revision,
      routeInputs: [{ track: 0, from: [3] }, { track: 3, from: [] }],
      mixer: {
        mode: "routed",
        tracks: [{ ...track, id: 0, name: "Master", output: null, inserts: [] }, { ...track, inserts }],
        sends: [], sidechains: [], sources: [], nextTrackId: 4, nextInsertId: 8, nextSendId: 1,
      },
      sources: [], effects: ["bitcrusher"], unsupported: {},
    });
    shell.invoke = async (command, args = {}, options) => {
      if (command === "audio_outputs") {
        return [{ id: "null", name: "Silent (QA mode)", kind: "headphones", isDefault: true, current: true, sampleRate: 32000 }];
      }
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      mock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_meter") return null;
      if (command === "mixer_view") return state();
      const slot = inserts.find(({ id }) => id === args.insert);
      if (command === "mixer_insert_meter") {
        if (!args.active) return null;
        if (!slot || args.track !== track.id || args.generation !== state().generation || args.revision !== revision) return null;
        if (mode !== "frozen") frames += 1600;
        const peak = mode === "idle" ? 0 : 0.3;
        return { generation: args.generation, revision, track: args.track,
          insert: mode === "foreign" ? 8 : args.insert, lease: args.lease,
          mixRevision: String(revision), frames: String(frames), before: [0, 0], after: [peak, peak / 2] };
      }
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
        return { status: "refused", state: state(), message: "Bitcrusher edit refused.", changed: false, createdIds: [] };
      }
      if (edit.kind === "setInsertBypass") {
        inserts = inserts.map((entry) => entry.id === edit.insert ? { ...entry, bypass: edit.bypass } : entry);
      } else if (edit.kind === "setInsert" || edit.kind === "applyPreset") {
        const params = edit.kind === "setInsert" ? edit.params
          : edit.preset === "Init" ? init : presets[edit.preset as keyof typeof presets];
        if (params?.length !== 6) throw new Error("Bitcrusher requires a complete bank");
        const current = inserts.find(({ id }) => id === edit.insert)!;
        if (edit.kind === "setInsert" && params.every((value, index) =>
          Math.fround(value) === Math.fround(current.params[index]))) {
          return { status: "applied", state: state(), changed: false, createdIds: [], message: null };
        }
        inserts = inserts.map((entry) => entry.id === edit.insert
          ? { ...entry, params, preset: edit.kind === "applyPreset" ? edit.preset : null }
          : entry);
      } else {
        throw new Error(`Unexpected mixer edit: ${edit.kind}`);
      }
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
    mock.emit("audio-event", { id: 100, kind: "switched", message: "Silent output changed." });
  }, { bank: STORED, init: INIT, presets: presets.bitcrusher });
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
  return { x, y };
}

test.use({ baseURL: PROD_URL, seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) },
  viewport: { width: 900, height: 900 }, reducedMotion: "no-preference" });

function opaqueRgb(value: string) {
  const color = parseColor(value);
  if (!color || color[3] !== 1) throw new Error(`Expected an opaque color, got ${value}`);
  const [red, green, blue] = color;
  return [red, green, blue] as const;
}

test("Bitcrusher output labels meet AA in Riso and Slate and keep the Play ink outside Slate", async ({ app }, info) => {
  const labels = ["Stepped output", "Mixed output", "Reduction"];
  await app.setViewportSize({ width: 1440, height: 900 });
  await app.emulateMedia({ reducedMotion: "reduce" });
  for (const { id } of themes) {
    await test.step(id, async () => {
      await app.evaluate(({ key, id }) => localStorage.setItem(key, id), { key: THEME_PREFERENCE_KEY, id });
      await app.reload();
      await workspaceReady(app);
      await expect(app.locator("html")).toHaveAttribute("data-theme", id);
      await installMixer(app);
      await app.getByRole("button", { name: "Mixer", exact: true }).click();
      await app.getByRole("button", { name: "Resample", exact: true }).click();
      const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
      await inspector.getByRole("button", { name: "Open Bitcrusher", exact: true }).click();
      const editor = inspector.getByRole("region", { name: "Bitcrusher", exact: true });

      const paint = await Promise.all(labels.map(async (name) => {
        const label = editor.getByText(name, { exact: true });
        await expect(label).toBeVisible();
        return label.evaluate((element, name) => {
          const style = getComputedStyle(element);
          let background = "transparent";
          for (let surface: Element | null = element; surface; surface = surface.parentElement) {
            background = getComputedStyle(surface).backgroundColor;
            if (background !== "rgba(0, 0, 0, 0)") break;
          }
          return { name, foreground: style.color, background, play: style.getPropertyValue("--play").trim() };
        }, name);
      }));
      await info.attach(`${id}-labels`, { body: JSON.stringify(paint), contentType: "application/json" });
      for (const { name, foreground, background, play } of paint) {
        if (id === "slate-system" || id === "riso") {
          const ratio = contrastRatio(opaqueRgb(foreground), opaqueRgb(background));
          expect.soft(ratio, `${id} ${name}: ${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
        }
        // Riso prints section titles in dark ink on a Play-coloured plate.
        if (id === "riso" && name !== "Mixed output") {
          expect.soft(opaqueRgb(background), `${id} ${name} plate follows Play`).toEqual(opaqueRgb(play));
        } else if (id !== "slate-system") {
          expect.soft(opaqueRgb(foreground), `${id} ${name} follows Play`).toEqual(opaqueRgb(play));
        }
      }
      if (id === "slate-system") {
        const toasts = app.getByRole("status", { name: "Messages" }).getByRole("button", { name: "Dismiss" });
        for (const toast of (await toasts.all()).reverse()) await toast.click();
        const capture = async (path: string, shown: string[], block: ScrollLogicalPosition) => {
          await editor.getByText(shown[0], { exact: true }).evaluate((element, block) => element.scrollIntoView({ block }), block);
          for (const name of shown) await expect(editor.getByText(name, { exact: true })).toBeInViewport({ ratio: 1 });
          await app.screenshot({ path: info.outputPath(path), animations: "disabled", scale: "css" });
        };
        await capture("slate-desktop.png", labels, "start");
        await app.setViewportSize({ width: 900, height: 560 });
        await capture("slate-compact-stepped.png", ["Stepped output"], "center");
        await capture("slate-compact-mixed.png", ["Mixed output"], "center");
        await capture("slate-compact-reduction.png", ["Reduction"], "center");
        await app.setViewportSize({ width: 1440, height: 900 });
      }
    });
  }
});

test("Bitcrusher edits the checked bank while measured activity leaves the schematic still", async ({ app, mock }, info) => {
  await installMixer(app);
  const control = (action: Exclude<keyof FixtureWindow["__crusherMixer"], "signal">) =>
    app.evaluate(action => (window as unknown as FixtureWindow).__crusherMixer[action](), action);
  const signal = (mode: Signal) => app.evaluate(mode =>
    (window as unknown as FixtureWindow).__crusherMixer.signal(mode), mode);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  const requests = async () => (await mock.calls("mixer_insert_meter")).map(({ args }) => args);
  const lease = async () => (await requests()).filter(call => call.active).at(-1)?.lease;
  const closed = (lease: unknown) => expect.poll(async () => (await requests()).some(call => call.lease === lease && !call.active)).toBe(true);

  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  await app.getByRole("button", { name: "Resample", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Bitcrusher", exact: true });
  const editor = inspector.getByRole("region", { name: "Bitcrusher", exact: true });
  const close = inspector.getByRole("button", { name: "Close insert editor" });
  const mix = editor.getByRole("slider", { name: "Mix" });
  const bits = editor.getByRole("slider", { name: "Bit depth" });
  const period = editor.getByRole("slider", { name: "Sample hold" });
  const picker = editor.getByRole("button", { name: /^Factory preset:/ });
  const plot = editor.getByRole("img", { name: /^Modeled dry input/ });
  const output = plot.locator("path.bitcrusher-output");
  const input = plot.locator("path.bitcrusher-input");
  const held = plot.locator("path.bitcrusher-held");
  const status = editor.getByRole("status");

  expect(await requests()).toHaveLength(0);
  await open.press("Enter");
  await expect(close).toBeFocused();
  await expect(bits).toHaveAttribute("aria-valuenow", "9.375");
  await expect(period).toHaveAttribute("aria-valuenow", "4.625");
  await expect(editor.getByText("6.92 kHz nominal at 32 kHz")).toBeVisible();
  await expect(held).toHaveCount(1);
  await expect(status).toHaveText("Live insert idle");
  const firstLease = await lease();
  const schematic = await output.getAttribute("d");
  if (schematic === null) throw new Error("Missing modeled output");

  await signal("live");
  await expect(status).toHaveText("Live insert signal");
  await app.emulateMedia({ reducedMotion: "reduce" });
  await expect(output).toHaveAttribute("d", schematic);
  await expect(status).toHaveText("Live insert signal");
  await plot.screenshot({ path: info.outputPath("bitcrusher-stepped-output.png"), scale: "css" });
  await signal("frozen");
  await expect(status).toHaveText("Live activity unavailable");
  await expect(output).toHaveAttribute("d", schematic);
  await signal("live");
  await expect(status).toHaveText("Live insert signal");
  await signal("foreign");
  await expect(status).toHaveText("Live activity unavailable");
  await signal("live");
  await expect(status).toHaveText("Live insert signal");
  await expect(output).toHaveAttribute("d", schematic);

  const jitter = editor.getByRole("slider", { name: "Jitter" });
  await jitter.press("End");
  const grip = await startDrag(app, jitter, -36);
  await expect(jitter).not.toHaveAttribute("aria-valuenow", "0.45");
  await app.mouse.move(grip.x, grip.y - 8);
  await expect(jitter).toHaveAttribute("aria-valuenow", "0.45");
  await app.mouse.up();
  await expect(jitter).toBeEnabled();
  expect(await writes()).toEqual([]);
  expect(await lease()).toBe(firstLease);
  await startDrag(app, mix, 36);
  await expect(mix).not.toHaveAttribute("aria-valuenow", "0.625");
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(mix).toHaveAttribute("aria-valuenow", "0.625");
  expect(await writes()).toEqual([]);

  await control("holdDetail");
  await mix.press("End");
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).toBeDisabled();
  await expect(mix).toBeFocused();
  await expect(picker).toBeDisabled();
  await closed(firstLease);
  await mix.press("Home");
  expect(await writes()).toEqual([{ kind: "setInsert", track: 3, insert: 7, params: [...STORED.slice(0, -1), 1] }]);
  await control("releaseDetail");
  await expect(mix).toBeEnabled();
  await expect(mix).toBeFocused();
  await expect(output).not.toHaveAttribute("d", schematic);

  await control("refuseNext");
  await mix.press("Home");
  await expect(inspector.getByRole("status").filter({ hasText: "Bitcrusher edit refused." })).toBeVisible();
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).toBeEnabled();

  await picker.press("Enter");
  await editor.getByRole("option", { name: "Loose Grain" }).click();
  await expect(bits).toHaveAttribute("aria-valuenow", "4");
  await expect(period).toHaveAttribute("aria-valuenow", "12");
  await expect(mix).toHaveAttribute("aria-valuenow", "0.8");
  await expect(mix).toBeEnabled();
  await expect(picker).toBeFocused();
  expect((await writes()).slice(2)).toEqual([{ kind: "applyPreset", track: 3, insert: 7, preset: "Loose Grain" }]);

  await expect(status).toHaveText("Live insert signal");
  const presetLease = await lease();
  const bypass = inspector.getByRole("switch", { name: "On", exact: true });
  await bypass.click();
  await expect(status).toHaveText("Insert bypassed");
  await expect(plot).toHaveAccessibleName("Modeled dry input and bypassed output");
  await expect(held).toHaveCount(0);
  const dryPath = await input.getAttribute("d");
  if (dryPath === null) throw new Error("Missing dry path");
  await expect(output).toHaveAttribute("d", dryPath);
  await expect(period).toHaveAttribute("aria-valuenow", "12");
  await closed(presetLease);

  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(bits).toHaveAttribute("aria-valuenow", "12");
  await expect(period).toHaveAttribute("aria-valuenow", "4");
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(bypass).not.toBeChecked();
  await expect(mix).toBeEnabled();
  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  expect((await writes()).slice(3)).toEqual([
    { kind: "setInsertBypass", track: 3, insert: 7, bypass: true },
    { kind: "applyPreset", track: 3, insert: 7, preset: "Init" },
  ]);
  await close.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(open).toBeFocused();
});
