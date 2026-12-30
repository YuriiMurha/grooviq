import type { Locator, Page } from "@playwright/test";
import { choosePickerOption, pickerButton } from "./listPickerHelpers";
import { resizeWorkspace } from "./workspaceHelpers";
import { gridCells, colourDistance, expect, grid, pixelsAt, project, soundsFor, test, workspaceReady } from "./fixture";
import { boxSelect, canvas, finishTool, keyTools, lane, local, nextFrame, openRoll, stats, twoChannels } from "./rollHelpers";
import { parseColor } from "../src/rack/palette";
import { contrastRatio, oklabDeltaE } from "../src/theme/contrast";
import { REQUIRED_THEME_TOKENS, THEME_COLOR_TOKENS, themeTokenProblems } from "../src/theme/contract";
import { themes, THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { roundedVelocityFills } from "../src/theme/velocityFills";

const drums = project(["Kick", "Snare", "Hat"], { 1: [0, 4, 12], 2: [4, 12], 3: [2, 6, 10, 14] });
drums.pattern.notes.push({ channel: 1, tick: 8 * 240, velocity: 0 });
const beat = twoChannels([
  { id: 1, channel: 1, tick: 480, length: 720, key: 60, velocity: 1 },
  { id: 2, channel: 1, tick: 1440, length: 480, key: 64, velocity: 0.5 },
  { id: 3, channel: 1, tick: 2400, length: 960, key: 67, velocity: 1, slide: true },
  { id: 4, channel: 2, tick: 480, length: 960, key: 64, velocity: 1 },
]);
beat.channels.push(...drums.channels.map((channel) => ({ ...channel, id: channel.id + 2 })));
beat.pattern.notes.push(...drums.pattern.notes.map((note) => ({ ...note, channel: note.channel + 2 })));
beat.nextId = beat.channels.length + 1;

const rackViewport = { width: 1280, height: 800 };
test.use({ seed: { project: beat, files: soundsFor(["Kick", "Snare", "Hat"]) }, viewport: rackViewport });

const compactViewport = { width: 900, height: 560 };
const pixelRgb = ([red, green, blue]: number[]) => [red / 255, green / 255, blue / 255] as const;

async function checkDeviceContrast(app: Page, synth: Locator) {
  const sub = synth.getByRole("slider", { name: "Sub level", exact: true });
  const octave = synth.getByRole("slider", { name: "Osc 1 octave", exact: true });
  await octave.press("Tab");
  const field = synth.getByRole("slider", { name: "Osc 1 semi", exact: true });
  await expect(field).toBeFocused();
  await expect(sub).toHaveAttribute("aria-valuenow", "0");
  for (const viewport of [compactViewport, rackViewport]) {
    await app.setViewportSize(viewport);
    await nextFrame(app);
    const [frame, dial, box] = await Promise.all([synth.boundingBox(), sub.locator("svg").boundingBox(), field.boundingBox()]);
    if (!frame || !dial || !box) throw new Error("Missing instrument controls");
    // Sample the top of the unfilled arc, allowing for Riso dots and subpixel alignment.
    const x = dial.x - frame.x + dial.width / 2;
    const y = dial.y - frame.y;
    const arc = Array.from({ length: 7 }, (_, i) => ({ x: x + i - 3, y: y + 2 }));
    // Riso draws corner marks. The other themes draw a continuous outline.
    const edge = [1, 2, 3].map(offset => ({ x: box.x - frame.x + 4, y: box.y - frame.y - offset }));
    const [panel, backing, ...samples] = (await pixelsAt(app, synth, [
      { x, y: y - 2 }, { x: box.x - frame.x + 4, y: box.y - frame.y - 5 }, ...arc, ...edge,
    ])).map(pixelRgb);
    const track = Math.max(...samples.slice(0, arc.length).map(pixel => contrastRatio(pixel, panel)));
    const focus = Math.max(...samples.slice(arc.length).map(pixel => contrastRatio(pixel, backing)));
    expect.soft(track, `${viewport.width}px quiet Sub knob track`).toBeGreaterThanOrEqual(1.5);
    expect.soft(focus, `${viewport.width}px focused semitone field edge`).toBeGreaterThanOrEqual(3);
  }
}

type Renderer = "webgl2" | "canvas2d";
type RenderProbe = Window & { themeTestRenderers?: WeakMap<HTMLCanvasElement, Renderer> };

const quietNoteStrength = 0.45;
// How much white the playhead mixes into the steps of its column: a lit one flashes on the hit
// (tick 0 of the step) and settles before the next. `least` is how far its colour must then be
// from the same ink elsewhere.
const emptyWhite = 0.2;
const flashes = [
  { level: "on the hit", progress: 0, white: 0.95, least: 60 },
  { level: "settled", progress: 239, white: 0.45, least: 30 },
] as const;
const lightened = (color: readonly number[], white: number) => color.map((channel) => channel + (255 - channel) * white);

function themeRgb(values: Record<string, string>, name: string) {
  const color = parseColor(values[name] ?? "");
  if (!color || color[3] !== 1) throw new Error(`Expected an opaque color for ${name}: ${values[name]}`);
  const [red, green, blue] = color;
  return [red, green, blue] as const;
}

function nearestVelocityShadeDistance(primary: number[], slide: number[]) {
  // Both renderers scale the primary RGB from 45% to 100%. Project onto that segment.
  const lengthSquared = primary.reduce((sum, channel) => sum + channel * channel, 0);
  const projection = primary.reduce((sum, channel, index) => sum + channel * slide[index], 0);
  const strength = lengthSquared === 0 ? 1 : Math.max(quietNoteStrength, Math.min(1, projection / lengthSquared));
  return colourDistance(primary.map((channel) => channel * strength), slide);
}

async function reloadWithTheme(app: Page, id: string) {
  await app.evaluate(({ key, id }) => localStorage.setItem(key, id), { key: THEME_PREFERENCE_KEY, id });
  await app.reload();
  await workspaceReady(app);
}

async function checkPalette(app: Page, id: string, values: Record<string, string>) {
  const missingOverrides = await app.evaluate(id => {
    // The default rule also matches a themed root. Check ownership before its cascade can
    // hide a deleted variant token. Pure var() aliases can resolve against the active palette.
    const rules = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
    const defaults = rules.find((rule) => rule.selectorText === ":root");
    if (!defaults) throw new Error("Missing Riso root rule");
    const selector = `:root[data-theme="${id}"]`;
    const overrides = rules.filter((rule) => rule.selectorText.replaceAll("'", '"') === selector);
    return id === "riso" ? [] : Array.from(defaults.style).filter((name) =>
      name.startsWith("--") && !defaults.style.getPropertyValue(name).trim().startsWith("var(") &&
      !overrides.some((rule) => rule.style.getPropertyValue(name).trim()));
  }, id);
  expect(missingOverrides, `${id} supplies every non-alias token`).toEqual([]);
  expect(themeTokenProblems((name) => values[name] ?? ""), "all live theme tokens resolve").toEqual([]);

  const rgb = (name: string) => themeRgb(values, name);
  const bytes = (name: string) => rgb(name).map((channel) => 255 * channel);
  const inks = THEME_COLOR_TOKENS.filter((name) => name.startsWith("--ink-"));
  for (const ink of inks.filter((name) => name.endsWith("b"))) {
    for (const row of ["--roll-row", "--roll-row-black"]) {
      expect(contrastRatio(rgb(ink), rgb(row)), `${ink} over ${row}`).toBeGreaterThanOrEqual(3);
    }
    const primary = ink.slice(0, -1);
    expect(nearestVelocityShadeDistance(bytes(primary), bytes(ink)),
      `${ink} versus the closest velocity shade of ${primary}`).toBeGreaterThanOrEqual(48);
  }
  expect(contrastRatio(rgb("--on-accent"), rgb("--accent")), "accent foreground").toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(rgb("--on-play"), rgb("--play")), "Play foreground").toBeGreaterThanOrEqual(4.5);
  expect(colourDistance(bytes("--play"), bytes("--rec")), "Play versus Record").toBeGreaterThanOrEqual(48);
  if (id === "console") {
    expect(colourDistance(bytes("--play"), bytes("--accent")), "Console Play versus primary accent").toBeGreaterThanOrEqual(48);
  }
  const sectionInks = ["--dev-osc1", "--dev-osc2", "--dev-filter", "--dev-amp", "--dev-lfo", "--dev-mix", "--dev-voice"];
  const cardColor = rgb("--dev-card");
  for (const [index, ink] of sectionInks.entries()) {
    expect(contrastRatio(rgb(ink), cardColor), `${ink} caption over --dev-card`).toBeGreaterThanOrEqual(4.5);
    for (const other of sectionInks.slice(index + 1)) {
      const distance = colourDistance(bytes(ink), bytes(other));
      const deltaE = oklabDeltaE(rgb(ink), rgb(other));
      expect(distance >= 48 || deltaE >= 0.10,
        `${ink} versus ${other}: ${distance.toFixed(2)} RGB, ${deltaE.toFixed(4)} OKLab`).toBe(true);
    }
  }
  for (const text of ["--text", "--muted", "--faint", "--error", "--warn"]) {
    for (const surface of ["--bg", "--panel", "--raised"]) {
      expect(contrastRatio(rgb(text), rgb(surface)), `${text} over ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const surface of ["--well", "--line-soft"]) {
    expect(contrastRatio(rgb("--error"), rgb(surface)), `meter clip indicator over ${surface}`).toBeGreaterThanOrEqual(3);
  }
  expect(colourDistance(bytes("--mute"), bytes("--ok")), "mute versus on").toBeGreaterThanOrEqual(48);
  for (const status of ["--ok", "--error", "--select"]) {
    expect(colourDistance(bytes("--warn"), bytes(status)), `--warn versus ${status}`).toBeGreaterThanOrEqual(48);
  }
  if (id === "luminous") {
    for (const warning of ["--ink-3", "--ink-3b"]) {
      expect(colourDistance(bytes("--error"), bytes(warning)), `error versus ${warning}`).toBeGreaterThanOrEqual(48);
    }
  }
  for (const marker of ["--roll-key-held", "--roll-key-scale"]) {
    for (const key of ["--roll-key-white", "--roll-key-black"]) {
      if (id === "luminous") {
        expect(contrastRatio(rgb(marker), rgb(key)), `${marker} over ${key}`).toBeGreaterThanOrEqual(3);
      } else {
        // Riso pink and Taste butter remain distinct from the neutral keys by chroma.
        expect(colourDistance(bytes(marker), bytes(key)), `${marker} versus ${key}`).toBeGreaterThanOrEqual(90);
      }
    }
  }
  // The renderers round velocity shades differently. Compute each set once per ink
  // and compare all three outlines against it, including the slide inks.
  for (const ink of inks) {
    for (const renderer of ["webgl2", "canvas2d"] as const) {
      const fills = roundedVelocityFills(rgb(ink), quietNoteStrength, renderer);
      for (const state of ["--select", "--grid-focus", "--roll-select"]) {
        const outline = rgb(state);
        const nearest = Math.min(...fills.map(([r, g, b]) => oklabDeltaE(outline, [r / 255, g / 255, b / 255])));
        expect(nearest, `${renderer} ${state} versus ${ink} velocity shades in OKLab`).toBeGreaterThanOrEqual(0.10);
      }
    }
  }
  for (const ink of inks) {
    expect(colourDistance(bytes("--roll-playhead"), bytes(ink)), `--roll-playhead versus ${ink}`).toBeGreaterThanOrEqual(48);
  }
  for (const ink of inks.filter((name) => !name.endsWith("b"))) {
    expect(contrastRatio(rgb(ink), rgb("--step-lit")), `${ink} versus the unfilled step face`).toBeGreaterThanOrEqual(2.5);
    for (const { level, white, least } of flashes) {
      const lit = lightened(bytes(ink), white);
      expect(colourDistance(lit, bytes(ink)), `${ink} ${level} versus off the playhead's column`).toBeGreaterThanOrEqual(least);
      for (const empty of ["--step-a", "--step-b"]) {
        expect(colourDistance(lit, lightened(bytes(empty), emptyWhite)), `${ink} ${level} versus ${empty} in the column`).toBeGreaterThanOrEqual(150);
      }
    }
  }
}

for (const { id } of themes) {
  test(`${id} paints Solo consistently in the rack and mixer`, async ({ app }, info) => {
    await reloadWithTheme(app, id);
    await expect(app.locator("html")).toHaveAttribute("data-theme", id);

    const values = await app.locator("html").evaluate((root) => {
      const style = getComputedStyle(root);
      return Object.fromEntries(["--solo", "--mute", "--ok", "--warn"].map((name) => [name, style.getPropertyValue(name)]));
    });
    const bytes = (name: string) => themeRgb(values, name).map((channel) => 255 * channel);
    for (const other of ["--mute", "--ok", "--warn"]) {
      expect(colourDistance(bytes("--solo"), bytes(other)), `--solo versus ${other}`).toBeGreaterThanOrEqual(48);
    }
    const soloColor = `rgb(${bytes("--solo").map(Math.round).join(", ")})`;

    const rackSolo = app.getByRole("button", { name: "Solo Kick", exact: true });
    await rackSolo.click();
    await expect(rackSolo).toHaveAttribute("aria-pressed", "true");
    await expect(rackSolo).toHaveCSS("border-top-color", soloColor);
    await expect(rackSolo).toHaveCSS("background-color", soloColor);

    await app.goto("/mixer-fixture.html");
    await expect(app.locator("html")).toHaveAttribute("data-theme", id);
    const mixerSolo = app.getByRole("button", { name: "Solo Kick", exact: true });
    await mixerSolo.click();
    await expect(mixerSolo).toHaveAttribute("aria-pressed", "true");
    await expect(mixerSolo).toBeEnabled();
    await expect(mixerSolo).toHaveCSS("border-top-color", soloColor);
    // Resolve the theme colors in the button's scope using each browser's CSS serialization.
    const { tintedFill, textColor, faintColor } = await mixerSolo.evaluate((button, solo) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = `color-mix(in srgb, ${solo} 17%, var(--raised))`;
      probe.style.color = "var(--text)";
      button.append(probe);
      const style = getComputedStyle(probe);
      const tintedFill = style.backgroundColor;
      const textColor = style.color;
      probe.style.color = "var(--faint)";
      const faintColor = style.color;
      probe.remove();
      return { tintedFill, textColor, faintColor };
    }, soloColor);
    await expect(mixerSolo).toHaveCSS("background-color", tintedFill);
    await expect(mixerSolo).toHaveCSS("color", textColor);
    expect(textColor, "enabled and disabled Mixer Solo foreground tokens").not.toBe(faintColor);

    const { foreground, background } = await mixerSolo.evaluate((button) => {
      const style = getComputedStyle(button);
      // Normalize both rgb() and color(srgb …) to the same sRGB channels.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("Mixer Solo contrast needs a 2D canvas");
      context.globalCompositeOperation = "copy";
      const opaqueRgb = (value: string) => {
        context.fillStyle = "transparent";
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
        if (alpha !== 255) throw new Error(`Expected an opaque Mixer Solo color: ${value}`);
        return [red / 255, green / 255, blue / 255] as const;
      };
      return { foreground: opaqueRgb(style.color), background: opaqueRgb(style.backgroundColor) };
    });
    const soloContrast = contrastRatio(foreground, background);
    await info.attach("pressed Mixer Solo contrast", { body: soloContrast.toFixed(3), contentType: "text/plain" });
    expect(soloContrast, `${id} pressed Mixer Solo text over its tinted fill`).toBeGreaterThanOrEqual(4.5);

    await test.step("native-disabled pending pressed Mixer Solo uses --faint", async () => {
      await app.evaluate(() => window.mixerFixture.setPending("n-kick", true));
      await expect(mixerSolo).toHaveJSProperty("disabled", true);
      await expect(mixerSolo).not.toHaveAttribute("aria-disabled", "true");
      await expect(mixerSolo).toHaveAttribute("aria-pressed", "true");
      await expect.soft(mixerSolo, "native-disabled pending foreground").toHaveCSS("color", faintColor);
      await app.evaluate(() => window.mixerFixture.setPending("n-kick", false));
    });

    await test.step("ARIA-disabled pressed Mixer Solo uses --faint", async () => {
      await expect(mixerSolo).toBeEnabled();
      // The unsupported fixture starts unpressed. Set only the ARIA state on the pressed button.
      await mixerSolo.evaluate((button) => button.setAttribute("aria-disabled", "true"));
      await expect(mixerSolo).toHaveAttribute("aria-disabled", "true");
      await expect(mixerSolo).toHaveJSProperty("disabled", false);
      await expect(mixerSolo).toHaveAttribute("aria-pressed", "true");
      await expect.soft(mixerSolo, "ARIA-disabled foreground").toHaveCSS("color", faintColor);
      await mixerSolo.evaluate((button) => button.removeAttribute("aria-disabled"));
    });

    const mixerMute = app.getByRole("button", { name: "Mute Kick", exact: true });
    const muteColor = `rgb(${bytes("--mute").map(Math.round).join(", ")})`;
    await mixerMute.hover();
    await expect(mixerMute).not.toHaveCSS("border-top-color", muteColor);
    await mixerMute.click();
    await expect(mixerMute).toHaveAttribute("aria-pressed", "true");
    await expect(mixerMute).toHaveCSS("border-top-color", muteColor);
  });

  // Cover both extremes on the fallback: rounded, offset ink and square, aligned steps.
  const renderers: Renderer[] = id === "riso" || id === "industrial" ? ["webgl2", "canvas2d"] : ["webgl2"];
  for (const renderer of renderers) {
    test(`${id} paints the rack and roll on ${renderer} after a preference reload`, async ({ app, mock }, info) => {
      await app.addInitScript((force2d) => {
        const renderers = new WeakMap<HTMLCanvasElement, Renderer>();
        Object.defineProperty(window, "themeTestRenderers", { value: renderers });
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: unknown) {
          if (force2d && kind === "webgl2") return null;
          const context = get.call(this, kind, options);
          if (context && kind === "webgl2") renderers.set(this, "webgl2");
          if (context && kind === "2d") renderers.set(this, "canvas2d");
          return context;
        } as typeof get;
      }, renderer === "canvas2d");
      await reloadWithTheme(app, id);
      await expect(app.locator("html")).toHaveAttribute("data-theme", id);

      const values = await app.evaluate(names => {
        const style = getComputedStyle(document.documentElement);
        return Object.fromEntries(names.map(name => [name, style.getPropertyValue(name).trim()]));
      }, REQUIRED_THEME_TOKENS);
      if (renderer === "webgl2") await checkPalette(app, id, values);
      const bytes = (name: string) => themeRgb(values, name).map(channel => 255 * channel);
      const play = app.getByRole("button", { name: "Play", exact: true });
      const [playFill] = await pixelsAt(app, play, [{ x: 8, y: 18 }]);
      expect(colourDistance(playFill, bytes("--play")), "Play button fill").toBeLessThan(8);
      if (renderer === "webgl2") {
        const record = app.getByRole("button", { name: "Record", exact: true });
        await record.click();
        await expect(record).toHaveAttribute("aria-pressed", "true");
        // Wait for the pressed background transition before measuring either color.
        await expect(record).toHaveCSS("background-color", `rgb(${bytes("--rec").map(Math.round).join(", ")})`);
        const recordColors = {
          glyph: await record.locator("svg circle").evaluate((dot) => getComputedStyle(dot).fill),
          background: await record.evaluate((button) => getComputedStyle(button).backgroundColor),
        };
        expect(contrastRatio(themeRgb(recordColors, "glyph"), themeRgb(recordColors, "background")),
          "pressed Record glyph contrast").toBeGreaterThanOrEqual(3);
        await record.click();
        await expect(record).toHaveAttribute("aria-pressed", "false");
      }
      const stepGrid = grid(app);
      await expect.poll(() => stepGrid.evaluate((element: HTMLCanvasElement) =>
        (window as RenderProbe).themeTestRenderers?.get(element))).toBe(renderer);
      const cellPoint = await gridCells(app);
      const kick = cellPoint(2, 0);
      const [lit, cap, empty] = await pixelsAt(app, stepGrid, [kick, { ...kick, y: kick.y - 11 }, cellPoint(2, 1)]);
      expect(colourDistance(lit, bytes("--ink-1")), "lit Kick step").toBeLessThan(8);
      expect(colourDistance(cap, bytes("--step-lit")), "unfilled top of the lit step").toBeLessThan(8);
      expect(colourDistance(empty, bytes("--step-a")), "empty step").toBeLessThan(8);
      if (id !== "riso") {
        expect(values["--reg-x"]).toBe("0px");
        expect(values["--reg-y"]).toBe("0px");
        const [right, below, clearRight, clearBelow] = await pixelsAt(app, stepGrid, [
          { ...kick, x: kick.right + 1 },
          { ...kick, y: kick.bottom + 1 },
          { ...cellPoint(2, 1), x: cellPoint(2, 1).right + 1 },
          { ...cellPoint(2, 1), y: cellPoint(2, 1).bottom + 1 },
        ]);
        expect(colourDistance(right, clearRight), "no second ink in the gap to the right").toBeLessThan(8);
        expect(colourDistance(below, clearBelow), "no second ink in the gap below").toBeLessThan(8);
      }
      await app.screenshot({ path: info.outputPath("rack.png"), scale: "css", animations: "disabled" });
      for (const viewport of [rackViewport, compactViewport]) {
        await resizeWorkspace(app, viewport);
        await nextFrame(app);
        const resized = await gridCells(app);
        const gutter = { x: resized(2, 0).right + 2, y: resized(2, 0).y };
        const [emptyA, emptyB, gap, quiet, filled] = (await pixelsAt(app, stepGrid,
          [resized(2, 1), resized(2, 5), gutter, resized(2, 8), resized(2, 0)])).map(pixelRgb);
        // A zero-velocity hit has no fill. Only its face distinguishes it from a gap in the beat.
        expect.soft(Math.min(contrastRatio(quiet, emptyA), contrastRatio(quiet, emptyB)),
          `${viewport.width}px zero-velocity Kick versus both empty shades`).toBeGreaterThanOrEqual(1.25);
        expect.soft(contrastRatio(filled, quiet),
          `${viewport.width}px Kick fill versus the unfilled face`).toBeGreaterThanOrEqual(2.5);
        const firstBeat = contrastRatio(emptyA, gap);
        const secondBeat = contrastRatio(emptyB, gap);
        if (viewport === compactViewport) {
          await app.screenshot({ path: info.outputPath("rack-compact.png"), scale: "css", animations: "disabled" });
        }
        if (renderer === "webgl2") {
          // Pan rests at centre. Sample its unfilled right rim against the rack behind it.
          const pan = app.getByRole("slider", { name: "Kick pan", exact: true });
          const [track, panel] = (await pixelsAt(app, pan, [{ x: 19, y: 11 }, { x: 0, y: 0 }])).map(pixelRgb);
          expect.soft(contrastRatio(track, panel), `${viewport.width}px rack Pan track`).toBeGreaterThanOrEqual(1.5);
        }
        expect.soft(Math.min(firstBeat, secondBeat),
          `${viewport.width}px empty Kick steps versus gutter: ${firstBeat.toFixed(3)} / ${secondBeat.toFixed(3)}`).toBeGreaterThanOrEqual(1.20);
        expect.soft(contrastRatio(emptyA, emptyB),
          `${viewport.width}px alternating empty beat shades`).toBeGreaterThanOrEqual(1.08);
      }
      await resizeWorkspace(app, rackViewport);
      await nextFrame(app);

      // Put the focus on Kick's step 5 and the playhead on the same step. Kick and Snare are lit
      // there, Hat is empty, and a note of the Bass runs through.
      const at = (row: number, step: number, dx = 0, dy = 0) => ({ x: cellPoint(row, step).x + dx, y: cellPoint(row, step).y + dy });
      const besideKick = { x: cellPoint(2, 4).left - 2, y: cellPoint(2, 4).y };
      await stepGrid.focus();
      for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight"]) await app.keyboard.press(key);
      await expect.poll(async () => colourDistance((await pixelsAt(app, stepGrid, [besideKick]))[0], bytes("--grid-focus")),
        { message: "focused Kick step" }).toBeLessThan(8);
      const [kickOff, snareOff, gap] = await pixelsAt(app, stepGrid, [at(2, 0), at(3, 12), at(2, 5, 0, 20)]);
      const band = lightened(gap, 0.1);
      const well = lightened(bytes("--step-a"), emptyWhite);
      await app.keyboard.press("Space");
      await expect.poll(() => mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(true);
      for (const { level, progress, white, least } of flashes) {
        await mock.eval(`(m) => { m.hold(${4 * 240 + progress}); m.injectLive(true); }`);
        await nextFrame(app);
        const column: [string, { x: number; y: number }, number[]][] = [
          ["Kick", at(2, 4), lightened(bytes("--ink-1"), white)],
          ["Snare", at(3, 4), lightened(bytes("--ink-2"), white)],
          ["empty Hat step", at(4, 4), lightened(bytes("--step-b"), emptyWhite)],
          ["Kick's unfilled top", at(2, 4, 0, -11), lightened(bytes("--step-lit"), white / 2)],
          ["band between the rows", at(2, 4, 0, 20), band],
          ["band beside Snare, with no outline", { x: cellPoint(3, 4).left - 2, y: cellPoint(3, 4).y }, band],
          ["focus ring on Kick", besideKick, bytes("--grid-focus")],
          ["Bass well", at(0, 4), well],
          ["Bass well at the band's edge", { x: cellPoint(0, 4).left - 2, y: cellPoint(0, 4).y }, well],
          ["Bass well beside the band", { x: cellPoint(0, 4).left - 5, y: cellPoint(0, 4).y }, bytes("--step-a")],
          ["Bass note over the band", at(0, 4, 0, 10), bytes("--ink-4")],
        ];
        const painted = await pixelsAt(app, stepGrid, column.map(([, point]) => point));
        for (const [index, [name, , color]] of column.entries()) {
          expect.soft(colourDistance(painted[index], color), `${level}: ${name}`).toBeLessThan(8);
        }
        const [kickOn, snareOn, emptyOn] = painted;
        for (const [name, on, off] of [["Kick", kickOn, kickOff], ["Snare", snareOn, snareOff]] as const) {
          expect(colourDistance(on, off), `${level}: ${name} versus its ink off the column`).toBeGreaterThanOrEqual(least);
          expect(colourDistance(on, emptyOn), `${level}: ${name} versus an empty step in the column`).toBeGreaterThanOrEqual(150);
        }
      }
      await app.getByRole("button", { name: "Stop", exact: true }).click();

      await app.getByRole("button", { name: "Edit the Bass synth" }).click();
      const synth = app.getByRole("dialog", { name: "Bass synth" });
      const osc = synth.getByRole("region", { name: "Osc 1", exact: true });
      const [card] = await pixelsAt(app, osc, [{ x: 20, y: 3 }]);
      expect(colourDistance(card, bytes("--dev-card")), "synth card surface").toBeLessThan(8);
      if (renderer === "webgl2") await checkDeviceContrast(app, synth);
      await synth.getByRole("button", { name: /close/i }).click();

      await openRoll(app);
      expect((await stats(app)).renderer).toBe(renderer);
      const note = await local(app, 800, 60);
      const velocity = { x: (await local(app, 480, 60)).x + 1, y: 20 };
      const [noteFill, slideFill, halfVelocityFill] = await pixelsAt(app, canvas(app), [
        note, await local(app, 2800, 67), await local(app, 1650, 64),
      ]);
      const [bar] = await pixelsAt(app, lane(app), [velocity]);
      expect(colourDistance(noteFill, bytes("--ink-4")), "full-velocity Bass note").toBeLessThan(8);
      expect(colourDistance(slideFill, bytes("--ink-4b")), "full-velocity Bass slide note").toBeLessThan(8);
      const halfVelocityInk = bytes("--ink-4").map((channel) => channel * (1 + quietNoteStrength) / 2);
      expect(colourDistance(halfVelocityFill, halfVelocityInk), "half-velocity Bass note").toBeLessThan(8);
      expect(colourDistance(slideFill, halfVelocityFill), "slide versus half-velocity Bass note").toBeGreaterThanOrEqual(48);
      expect(colourDistance(bar, bytes("--ink-4")), "velocity bar").toBeLessThan(8);

      const [ghost, row] = await pixelsAt(app, canvas(app), [await local(app, 800, 64), await local(app, 3200, 64)]);
      const ghostInk = bytes("--ink-2");
      const ghostFill = ghostInk.map((channel, index) => channel * 0.30 + row[index] * 0.70);
      expect(colourDistance(ghost, ghostFill), "Lead ghost note at 30% opacity").toBeLessThan(8);
      expect(colourDistance(ghost, row)).toBeGreaterThan(25);

      await boxSelect(app, 400, 61, 1250, 59);
      const [selectedBar] = await pixelsAt(app, lane(app), [velocity]);
      expect(colourDistance(selectedBar, bytes("--roll-select")), "selected velocity bar").toBeLessThan(8);
      if (renderer === "webgl2") {
        await app.screenshot({ path: info.outputPath("roll.png"), scale: "css", animations: "disabled" });
        const scope = await keyTools(app);
        await choosePickerOption(app, "Key", "C", scope);
        await expect(pickerButton(scope, "Scale")).toHaveAccessibleName("Scale: Major");
        if (scope !== app) await finishTool(app);
        const warning = app.getByText("Unsaved changes", { exact: true });
        await expect(warning).toHaveCSS("color", `rgb(${bytes("--warn").map(Math.round).join(", ")})`);
        await expect.poll(async () => (await stats(app)).scaleMask).toBe(0b101010110101);
        const keys = app.getByRole("group", { name: "Piano keys" });
        for (const [key, name] of [[60, "root C4"], [62, "in-scale D4"]] as const) {
          const [marker] = await pixelsAt(app, keys.locator(`[data-key="${key}"]`), [{ x: 1, y: 5 }]);
          expect(colourDistance(marker, bytes("--roll-key-scale")), `${name} scale stripe`).toBeLessThan(8);
        }
        await app.screenshot({ path: info.outputPath("roll-c-major.png"), scale: "css", animations: "disabled" });
      }

      const octave = app.getByRole("group", { name: "Piano keys" }).getByText("C4", { exact: true });
      const facePoint = await octave.evaluate((key) => {
        const caption = document.createRange();
        caption.selectNodeContents(key);
        const glyph = caption.getBoundingClientRect();
        const face = key.getBoundingClientRect();
        // Sample beside the text, inside the key face and clear of the left scale stripe.
        return { x: glyph.left - face.left - 3, y: face.height / 2 };
      });
      const octavePaint = async (state: "rest" | "held" | "released") => {
        const [face] = await pixelsAt(app, octave, [facePoint]);
        const color = await octave.evaluate((key) => getComputedStyle(key).color);
        const [red, green, blue] = face;
        const ratio = contrastRatio(themeRgb({ color }, "color"), [red / 255, green / 255, blue / 255]);
        if (state !== "released") await octave.screenshot({ path: info.outputPath(`c4-${state}.png`), scale: "css" });
        return { face, color, ratio };
      };

      const rest = await octavePaint("rest");
      expect(colourDistance(rest.face, bytes("--roll-key-white")), "C4 resting face").toBeLessThan(8);
      expect(rest.ratio, "C4 resting caption contrast").toBeGreaterThanOrEqual(4.5);
      await octave.hover({ position: facePoint });
      const c4IsSounding = () => mock.eval<boolean>('(m) => m.state.live.has("1:60")');
      await app.mouse.down();
      try {
        await expect.poll(c4IsSounding, { message: "C4 is sounding while held" }).toBe(true);
        const held = await octavePaint("held");
        expect(colourDistance(held.face, bytes("--roll-key-held")), "C4 held face").toBeLessThan(8);
        expect.soft(held.ratio, "C4 held caption contrast").toBeGreaterThanOrEqual(4.5);
      } finally {
        await app.mouse.up();
      }
      await expect.poll(c4IsSounding, { message: "C4 is silent after pointer-up" }).toBe(false);
      expect(await octavePaint("released"), "C4 resting paint returns after pointer-up").toEqual(rest);
    });
  }
}

test("loop numbers, master Pan and field focus contrast with their painted backgrounds", async ({ app }) => {
  const rgb = ([r, g, b]: number[]) => [r / 255, g / 255, b / 255] as const;
  const setTheme = (id: string) => app.evaluate(theme => { document.documentElement.dataset.theme = theme; }, id);
  const labelContrast = async (label: Locator, surface: Locator) => {
    const color = await label.evaluate(element => getComputedStyle(element).color);
    // Sample the clear padding next to the text, including the loop overlay or master tint.
    const [backing] = await pixelsAt(app, surface, [{ x: 2, y: 2 }]);
    return contrastRatio(themeRgb({ color }, "color"), rgb(backing));
  };

  await app.setViewportSize({ width: 900, height: 560 });
  await app.keyboard.press("F5");
  const ruler = app.getByRole("group", { name: "Playlist loop ruler" });
  await expect(ruler).toHaveAttribute("aria-disabled", "false");
  await ruler.press("Shift+Home");
  await expect(app.getByRole("button", { name: "Loop on", exact: true })).toBeVisible();
  const tempo = app.getByRole("textbox", { name: "BPM", exact: true });
  const length = app.getByRole("spinbutton", { name: "Pattern length" });
  for (const { id } of themes) {
    await setTheme(id);
    for (const [name, field] of [["tempo", tempo], ["pattern length", length]] as const) {
      await field.press("ArrowRight");
      const box = await field.boundingBox();
      if (!box) throw new Error(`Missing ${name} field`);
      // A CSS-pixel screenshot starts at the floored origin. The underline snaps to the bottom edge.
      const y = Math.round(box.y + box.height) - Math.floor(box.y) - 1;
      const [backing, ...edge] = (await pixelsAt(app, field, [y - 3, y - 1, y].map(row => ({ x: 2, y: row })))).map(rgb);
      const focus = Math.max(...edge.map(pixel => contrastRatio(pixel, backing)));
      expect.soft(focus, `${id} ${name} focus`).toBeGreaterThanOrEqual(3);
    }
    expect.soft(await labelContrast(ruler.locator("span").first(), ruler), `${id} bar over loop`).toBeGreaterThanOrEqual(4.5);
  }

  await app.goto("/mixer-fixture.html?still=1");
  const pan = app.getByRole("slider", { name: "Master pan", exact: true });
  await expect(pan).toBeVisible();
  for (const { id } of themes) {
    await setTheme(id);
    expect.soft(await labelContrast(pan.locator(".dk-label"), pan), `${id} master Pan`).toBeGreaterThanOrEqual(4.5);
  }
});
