import { expectChoicesReachable } from "./listPickerHelpers";
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { parseColor } from "../src/rack/palette";
import { contrastRatio } from "../src/theme/contrast";
import { themes } from "../src/theme/preference";
import type { MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";
import { expect, presetValues, project, soundsFor, test } from "./fixture";

const beat = project(["Percussion", "Bass"]);
Object.assign(beat.channels[1], {
  kind: "synth", sample: null, synth: presetValues("808 Glide"), preset: "808 Glide",
});
test.use({ seed: { project: beat, files: soundsFor(["Percussion"]) }, reducedMotion: "reduce" });

async function measure(root: Locator, theme: string) {
  return root.evaluate(async (panel, id) => {
    document.documentElement.dataset.theme = id;
    // A cold font request can start after fonts.ready has already resolved.
    const title = panel.querySelector(".insert-editor-heading h2, .ds-heading h3, .device-title, .dk-value") ?? panel;
    const style = getComputedStyle(title);
    await document.fonts.load(`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`, "Bass");
    await new Promise(requestAnimationFrame);
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    const controls = panel.querySelectorAll("button, input, select, summary, [role=slider], [role=switch], [role=radio], [role=img], canvas");
    return [...controls].filter(el => el.getClientRects().length).map(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return {
        label: el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40),
        rect: [x, y, width, height],
      };
    });
  }, theme);
}

async function checkThemes(root: Locator) {
  const [reference, ...others] = themes;
  const baseline = await measure(root, reference.id);
  expect(baseline.length).toBeGreaterThan(0);
  for (const theme of others) {
    const current = await measure(root, theme.id);
    expect(current).toHaveLength(baseline.length);
    const moved = current.flatMap(({ label, rect }, i) => {
      const before = baseline[i];
      if (before.label === label && rect.every((v, j) => Math.abs(v - before.rect[j]) < 0.1)) return [];
      return [{ label, before: before.rect, after: rect }];
    });
    expect.soft(moved, `${reference.name} → ${theme.name}`).toEqual([]);
  }
}

for (const name of ["Bass synth", "Percussion sampler"]) {
  test(`${name} controls stay in place across themes`, async ({ app }) => {
    await app.getByRole("button", { name: `Edit the ${name}` }).click();
    const editor = app.getByRole("dialog", { name });
    await expect(editor.getByRole("img").first()).toBeVisible();
    await checkThemes(editor);
  });
}

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
const presets = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets;

const editors = {
  algorithmic_reverb: "Algorithmic Reverb",
  bitcrusher: "Bitcrusher",
  character_delay: "Character Delay",
  drum_shaper: "Drum Shaper",
  fattener: "Fattener",
  half_time: "Half-time",
  lofi_colour: "Lo-fi Colour",
  ott: "Multiband Compressor",
  saturation: "Saturation",
  shimmer_reverb: "Shimmer Reverb",
} as const;

// A single insert at its factory defaults and one routed send. Only native IPC is replaced.
async function installInsert(app: Page, generation: number, device: keyof typeof editors) {
  const values = params[device].map(param => Math.fround(param.default));
  const track = { level: { db: 0 }, pan: 0, mute: false, solo: false, output: 0, inserts: [] };
  const snapshot: MixerSnapshot = {
    generation, revision: 0, sources: [], effects: [device], unsupported: {},
    routeInputs: [{ track: 0, from: [1, 2] }, { track: 1, from: [] }, { track: 2, from: [1] }],
    mixer: {
      mode: "routed", sources: [], sidechains: [], nextTrackId: 3, nextInsertId: 2, nextSendId: 2,
      tracks: [
        { ...track, id: 0, name: "Master", output: null,
          inserts: [{ id: 1, device, params: values, bypass: false, seed: "0", preset: null }] },
        { ...track, id: 1, name: "Percussion" },
        { ...track, id: 2, name: "Room" },
      ],
      sends: [{ id: 1, from: 1, to: 2, tap: "post", gain: 0.5 }],
    },
  };
  const detail: MixerInsertDetail = {
    generation, revision: 0, track: 0, insert: 1, effectId: device, params: values,
    active: true, preset: null, factoryPresets: Object.keys(presets[device]),
  };
  await app.evaluate(({ snapshot, detail }) => {
    const { __TAURI_INTERNALS__: shell } = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, ...args: unknown[]) => Promise<unknown> };
    };
    const invoke = shell.invoke.bind(shell);
    shell.invoke = async (command, ...args) => {
      if (command === "mixer_view") return snapshot;
      if (command === "mixer_insert_detail") return { status: "applied", detail };
      if (command === "mixer_meter" || command === "mixer_insert_meter") return null;
      return invoke(command, ...args);
    };
  }, { snapshot, detail });
}

function opaqueRgb(value: string) {
  const rgba = parseColor(value);
  if (!rgba || rgba[3] !== 1) throw new Error(`Expected an opaque colour, got ${value}`);
  const [red, green, blue] = rgba;
  return [red, green, blue] as const;
}

// A band may set its ink on the controls below the heading. Riso still needs
// an opaque plate behind the dark letters at the top of the section.
async function checkRisoHeadings(editor: Locator) {
  const headings = await editor.evaluate(panel => {
    document.documentElement.dataset.theme = "riso";
    return [...panel.querySelectorAll("h3")].map(heading => {
      const style = getComputedStyle(heading);
      return { ink: style.color, plate: style.backgroundColor, label: heading.textContent };
    });
  });
  expect(headings.length).toBeGreaterThan(0);
  for (const { ink, plate, label } of headings) {
    expect(contrastRatio(opaqueRgb(ink), opaqueRgb(plate)), label).toBeGreaterThanOrEqual(4.5);
  }
}

for (const device of Object.keys(editors) as (keyof typeof editors)[]) {
  const name = editors[device];
  test(`${name} controls stay in place across themes`, async ({ app, mock }) => {
    await installInsert(app, (await mock.view()).generation, device);
    await app.getByRole("button", { name: "Mixer", exact: true }).click();
    await app.getByRole("button", { name: "Master", exact: true }).first().press("Enter");
    const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
    await inspector.getByRole("button", { name: `Open ${name}`, exact: true }).press("Enter");
    const editor = inspector.getByRole("region", {
      name: device === "drum_shaper" ? "Drum Shaper controls" : name, exact: true,
    });
    await expect(editor.getByRole("slider").first()).toBeVisible();
    if (device !== "drum_shaper") await checkRisoHeadings(editor);
    if (device === "character_delay") {
      await expect(app.getByRole("slider", { name: "Send to Room amount" })).toBeVisible();
      await checkThemes(app.locator(".mx"));
    } else {
      await checkThemes(editor);
    }
  });
}

test("the preset list takes the first Escape and leaves its device open in every theme", async ({ app, mock }, info) => {
  await installInsert(app, (await mock.view()).generation, "bitcrusher");
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  await app.getByRole("button", { name: "Master", exact: true }).first().press("Enter");
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  await inspector.getByRole("button", { name: "Open Bitcrusher" }).press("Enter");
  const picker = inspector.getByRole("button", { name: /^Factory preset:/ });
  const list = inspector.getByRole("listbox", { name: "Factory preset" });
  for (const { id } of themes) {
    await measure(inspector, id);
    await picker.click();
    await expect(list).toBeFocused();
    await app.keyboard.press("End");
    await expect(list.getByRole("option").last()).toBeInViewport({ ratio: 1 });
    await expectChoicesReachable(list);
    await info.attach(`preset-${id}-1280.png`, { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
    await app.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(picker).toBeFocused();
  }
  expect(await mock.calls("mixer_edit")).toHaveLength(0);
});
