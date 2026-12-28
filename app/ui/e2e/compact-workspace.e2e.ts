import type { Locator, Page } from "@playwright/test";
import { expect, project, soundsFor, test, workspaceReady } from "./fixture";
import { pickerButton } from "./listPickerHelpers";
import { at, sessionNotes, settled, stats, tool, twoChannels } from "./rollHelpers";

async function bothPanes(page: Page) {
  await workspaceReady(page);
  await page.keyboard.press("F7");
  await expect(page.getByRole("region", { name: "Channel rack" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Piano roll", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Piano roll note grid" })).toBeFocused();
  // A finite local guard: no polling an empty/hidden canvas into acceptance.
  const frames = await page.locator(".rack-head, .inline-instrument").evaluateAll(async (headers) => {
    const samples: number[][] = [];
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      samples.push(headers.flatMap((el) => {
        const r = el.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height];
      }));
    }
    return samples;
  });
  expect(frames[0]).toHaveLength(8);
  expect(frames[1]).toEqual(frames[0]);
  expect(frames[2]).toEqual(frames[1]);
}

async function contained(child: Locator, parent: Locator) {
  const c = await child.boundingBox();
  const p = await parent.boundingBox();
  expect(c).not.toBeNull();
  expect(p).not.toBeNull();
  if (!c || !p) throw new Error("visible geometry required");
  expect(c.width).toBeGreaterThan(0);
  expect(c.height).toBeGreaterThan(0);
  expect(c.x).toBeGreaterThanOrEqual(p.x);
  expect(c.y).toBeGreaterThanOrEqual(p.y);
  expect(c.x + c.width).toBeLessThanOrEqual(p.x + p.width);
  expect(c.y + c.height).toBeLessThanOrEqual(p.y + p.height);
}

test.describe("compact project identity", () => {
  const longName = "East Warehouse Live Sessions — Percussion and Synth Instrumentals";
  const longPath = `/qa/projects/${longName}.grooviq`;
  const outputName = "Warehouse Studio Monitor Output";
  const kick = project(["Kick"], { 1: [0, 8] });
  test.use({
    viewport: { width: 900, height: 560 },
    seed: {
      outputName,
      project: kick,
      files: { ...soundsFor(["Kick"]), [longPath]: { kind: "project", project: kick } },
    },
  });

  test("toolbar keeps project identity, save state and controls readable", async ({ app, mock }) => {
    const toolbar = app.locator(".toolbar");
    const projectColumn = toolbar.locator(".toolbar-project");
    const shortName = toolbar.getByRole("button", { name: "QA beat", exact: true });
    const mute = app.getByRole("region", { name: "Channel rack" }).getByRole("button", { name: "Mute Kick" });
    const output = toolbar.getByRole("button", { name: outputName });
    const outputLabel = output.getByText(outputName, { exact: true });
    const play = toolbar.getByRole("button", { name: "Play", exact: true });
    const controls = [
      play,
      ...["Stop", "Record", "Metronome", "Typing keyboard", "Playlist", "Mixer"]
        .map((name) => toolbar.getByRole("button", { name, exact: true })),
      output,
      pickerButton(app, "Playback mode"),
      toolbar.getByRole("button", { name: /^Beats per bar:/ }),
      toolbar.getByRole("button", { name: /^Beat note value:/ }),
      toolbar.getByRole("textbox", { name: "BPM" }),
      toolbar.getByRole("timer", { name: "Position" }),
      toolbar.getByRole("img", { name: "Master level meter" }),
    ];

    async function fits(label: Locator) {
      await expect(label).toBeVisible();
      await contained(label, projectColumn);
      const { scrollWidth, clientWidth, fontSize } = await label.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        fontSize: parseFloat(getComputedStyle(el).fontSize),
      }));
      expect(scrollWidth, `full text of "${await label.innerText()}"`).toBeLessThanOrEqual(clientWidth);
      expect(fontSize).toBeGreaterThanOrEqual(11);
    }

    async function controlsFit() {
      for (const control of controls) {
        await expect(control).toBeVisible();
        await expect(control).toBeInViewport({ ratio: 1 });
        await contained(control, toolbar);
      }
    }

    await app.evaluate(() => document.fonts.ready.then(() => true));
    for (const [width, height] of [
      [900, 560], [1010, 560], [1075, 560], [1120, 560], [1121, 560],
      [1280, 800], [1440, 900], [1920, 1080],
    ]) {
      await app.setViewportSize({ width, height });
      await test.step(`${width}×${height} toolbar fits`, async () => {
        await fits(shortName.getByText("QA beat", { exact: true }));
        await fits(projectColumn.getByText("Not saved yet", { exact: true }));
        const projectBox = await projectColumn.boundingBox();
        const playBox = await play.boundingBox();
        if (!projectBox || !playBox) throw new Error("visible project and Play button required");
        expect(projectBox.x + projectBox.width, "project column ends before Play").toBeLessThanOrEqual(playBox.x);
        await controlsFit();
      });
    }

    const wideOutputWidth = await outputLabel.evaluate((el) => el.clientWidth);
    await test.step("900×560 long output leaves room for the project and save state", async () => {
      await app.setViewportSize({ width: 900, height: 560 });
      await expect(output).toHaveAttribute("title", new RegExp(outputName));
      await expect(output).toHaveAccessibleName(new RegExp(outputName));
      await app.setViewportSize({ width: 1075, height: 560 });
      const { scrollWidth, clientWidth, textOverflow } = await outputLabel.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        textOverflow: getComputedStyle(el).textOverflow,
      }));
      expect(textOverflow).toBe("ellipsis");
      expect(scrollWidth).toBeGreaterThan(clientWidth);
      expect(clientWidth).toBeLessThan(wideOutputWidth);
      await app.setViewportSize({ width: 900, height: 560 });
      await fits(shortName.getByText("QA beat", { exact: true }));
      await mute.click();
      await fits(projectColumn.getByText("Unsaved changes", { exact: true }));
    });

    await test.step("1121×560 keeps the dirty save state readable in the wider toolbar", async () => {
      await app.setViewportSize({ width: 1121, height: 560 });
      await fits(projectColumn.getByText("Unsaved changes", { exact: true }));
    });

    await app.setViewportSize({ width: 900, height: 560 });
    await mock.eval(`(m) => m.queueDialog(${JSON.stringify(longPath)})`);
    await shortName.click();
    await app.getByRole("menuitem", { name: "Open…" }).click();
    await app.getByRole("button", { name: "Don't save" }).click();

    const longProject = toolbar.getByRole("button", { name: longName, exact: true });
    await expect(longProject).toBeVisible();
    await expect(longProject).toHaveAttribute("title", longName);
    const longLabel = longProject.getByText(longName, { exact: true });
    expect(await longLabel.evaluate((el) => (
      el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis"
    ))).toBe(true);
    await contained(longProject, toolbar);
    await fits(projectColumn.getByText(/^Saved /));
    await mute.click();
    await fits(projectColumn.getByText("Unsaved changes", { exact: true }));
    await controlsFit();

    const menu = toolbar.getByRole("menu", { name: "Project" });
    await longProject.press("Enter");
    await expect(menu.getByRole("menuitem", { name: "New", exact: true })).toBeFocused();
    await app.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(longProject).toBeFocused();
  });
});

async function geometry(page: Page) {
  const compact = page.viewportSize()!.width === 900;
  const header = page.locator(".rack-head");
  expect((await header.boundingBox())?.height).toBe(compact ? 32 : 38);
  expect(await header.locator("h2").evaluate(el => getComputedStyle(el).fontSize)).toBe(compact ? "12px" : "14px");
  const metadata = header.locator(".pattern-length");
  expect((await metadata.boundingBox())?.height).toBe(24);
  await contained(metadata, header);
  await contained(page.getByRole("toolbar", { name: "Piano roll tools" }), header);
  await contained(page.getByRole("button", { name: "Maximize notes" }), header);
  await contained(page.locator(".inline-instrument"), page.getByRole("region", { name: "Piano roll", exact: true }));
  const output = page.locator("button.chip[aria-haspopup='dialog']");
  expect((await output.boundingBox())?.height).toBe(compact ? 26 : 32);
  expect(await output.evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.gap, s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft, s.borderRadius];
  })).toEqual(compact ? ["4px", "3px", "6px", "3px", "6px", "4px"] : ["4px", "3px", "8px", "3px", "8px", "4px"]);
  await contained(output, page.locator(".toolbar"));
  await contained(page.getByRole("spinbutton", { name: "Pattern length" }), page.locator(".pattern-length"));
}

test.describe("compact workspace metadata", () => {
  test.use({ seed: { project: twoChannels([]) } });
  for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [900, 560]]) {
    test(`${width}x${height} rack title, note tools and output fit together`, async ({ app }) => {
      await app.setViewportSize({ width, height });
      expect(await app.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([width, height]);
      await bothPanes(app);
      await geometry(app);
    });
  }

  test("PatternLength Enter commits actual model steps", async ({ app, mock }) => {
    await bothPanes(app);
    const input = app.getByRole("spinbutton", { name: "Pattern length" });
    await input.fill("32");
    await input.press("Enter");
    await expect.poll(async () => (await mock.view()).pattern.steps).toBe(32);
    await expect(input).toHaveValue("32");
    await expect(input).not.toBeFocused();
  });

  test("PatternLength blur commits actual model steps", async ({ app, mock }) => {
    await bothPanes(app);
    const input = app.getByRole("spinbutton", { name: "Pattern length" });
    await input.fill("24");
    await input.press("Tab");
    await expect.poll(async () => (await mock.view()).pattern.steps).toBe(24);
    await expect(input).toHaveValue("24");
    await expect(input).not.toBeFocused();
  });

  test("Output pointer, Escape and actual-opener focus return including WebKit body fallback", async ({ app }) => {
    await bothPanes(app);
    const output = app.locator("button.chip[aria-haspopup='dialog']");
    const dialog = app.getByRole("dialog", { name: "Settings" });
    await output.focus();
    await output.click();
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await app.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(output).toBeFocused();
    // WebKit pointer clicks leave body active; exercise that actual browser path as well.
    await output.evaluate((el) => (el as HTMLElement).blur());
    expect(await app.evaluate(() => document.activeElement === document.body)).toBe(true);
    await output.click();
    await expect(dialog).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(output).toBeFocused();
  });
});

test.describe("long generated metadata", () => {
  const name = "Generated channel with a deliberately long musical label ".repeat(8);
  const seedProject = project([name]);
  seedProject.pattern.name = "Generated pattern with a deliberately long musical label ".repeat(8);
  test.use({ viewport: { width: 900, height: 560 }, seed: { project: seedProject, files: soundsFor([name]) } });

  test("Long generated metadata remains contained", async ({ app }) => {
    expect(await app.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([900, 560]);
    const checkLabel = async (label: Locator) => {
      await expect(label).toBeVisible();
      expect(await label.evaluate((el) => {
        const s = getComputedStyle(el);
        return el.scrollWidth > el.clientWidth && s.textOverflow === "ellipsis" && s.whiteSpace === "nowrap";
      })).toBe(true);
      await contained(label, label.locator(".."));
    };
    await checkLabel(app.locator(".rack-head > span b"));
    await bothPanes(app);
    await geometry(app);
    await checkLabel(app.locator(".inline-instrument > b"));
    const input = app.getByRole("spinbutton", { name: "Pattern length" });
    await input.click();
    await expect(input).toBeFocused();
  });
});

async function noteAreaGeometry(page: Page) {
  const body = page.getByRole("region", { name: "Piano roll", exact: true }).locator(".roll-body");
  await expect(body).toHaveCount(1);
  return body.evaluate(async (element) => {
    // Read real DOM geometry even at zero height: a hidden note surface must fail the
    // minimum-height assertion, rather than time out waiting to become visible.
    const notes = element.querySelector<HTMLCanvasElement>("canvas[aria-label='Piano roll notes']");
    if (!notes) throw new Error("The actual piano-roll note canvas must be mounted");
    const samples = [];
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const bodyBox = element.getBoundingClientRect();
      const canvasBox = notes.getBoundingClientRect();
      samples.push({ bodyWidth: bodyBox.width, bodyHeight: bodyBox.height,
        canvasWidth: canvasBox.width, canvasHeight: canvasBox.height });
    }
    return samples;
  });
}

async function minimumNoteArea(page: Page) {
  const samples = await noteAreaGeometry(page);
  expect(samples[1]).toEqual(samples[0]);
  expect(samples[2]).toEqual(samples[1]);
  expect(samples[2].bodyWidth).toBeGreaterThan(0);
  expect(samples[2].canvasWidth).toBeGreaterThan(0);
  expect(samples[2].bodyHeight).toBeGreaterThanOrEqual(112);
  expect(samples[2].canvasHeight).toBeGreaterThanOrEqual(112);
}

const rackPaneHeight = (page: Page) => page.locator(".panel-rack").evaluate((element) => element.getBoundingClientRect().height);
const noteHeight = (page: Page) => page.getByLabel("Piano roll notes", { exact: true })
  .evaluate((element) => element.getBoundingClientRect().height);

async function fitFromLarge(page: Page) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await bothPanes(page);
  await minimumNoteArea(page);
  const height = await noteHeight(page);
  await page.setViewportSize({ width: 900, height: 560 });
  await expect(page.getByRole("region", { name: "Playlist", exact: true })).toBeInViewport();
  await minimumNoteArea(page);
  return height;
}

async function measuredPanelChrome(page: Page) {
  return page.evaluate(() => {
    const measure = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        x: box.x, y: box.y, width: box.width, height: box.height,
        paddingTop: Number.parseFloat(style.paddingTop), paddingBottom: Number.parseFloat(style.paddingBottom),
        borderTop: Number.parseFloat(style.borderTopWidth), borderBottom: Number.parseFloat(style.borderBottomWidth),
        minHeight: style.minHeight, flexShrink: style.flexShrink, boxSizing: style.boxSizing,
      };
    };
    const workspace = document.querySelector<HTMLElement>(".workspace");
    const rackBody = measure(document.querySelector(".rack-body"));
    const rackHeader = measure(document.querySelector(".panel-rack .rack-head"));
    const firstRackRow = measure(document.querySelector(".rack-rows .channel-row"));
    const instrument = measure(document.querySelector(".inline-instrument"));
    const tools = measure(document.querySelector(".roll-tools"));
    const velocity = measure(document.querySelector(".roll-lane"));
    return {
      observation: "after-case DOM measurements; absent elements remain null",
      viewport: { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio },
      fonts: { status: document.fonts.status, family: getComputedStyle(document.body).fontFamily },
      remainingViewport: measure(workspace?.parentElement ?? null),
      innerWorkspace: measure(workspace),
      rackPane: measure(document.querySelector(".panel-rack")),
      rackContent: measure(document.querySelector(".rack")),
      rollPane: measure(document.querySelector(".panel-roll")),
      noteBody: measure(document.querySelector(".roll-body")),
      noteCanvas: measure(document.querySelector("canvas[aria-label='Piano roll notes']")),
      intrinsicChrome: {
        rackHeader, firstRackRow, rackBody,
        rackPadding: rackBody ? rackBody.paddingTop + rackBody.paddingBottom : null,
        instrument, tools, velocity,
      },
      lower: measure(document.querySelector(".workspace-playlist")),
      folded: measure(document.querySelector(".playlist-restore")),
    };
  });
}

test.describe("actual note-area minimum with both panes", () => {
  test.use({ seed: { project: twoChannels([]) } });

  test.afterEach(async ({ app }, info) => {
    await info.attach("actual-panel-chrome", {
      body: JSON.stringify(await measuredPanelChrome(app)), contentType: "application/json",
    });
    const image = info.outputPath("actual-note-area.png");
    await app.screenshot({ path: image, animations: "disabled", scale: "css" });
    await info.attach("actual-note-area", { path: image, contentType: "image/png" });
  });

  test("fresh 900x560 keeps actual note body and canvas at least 112px", async ({ app }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    expect(await app.evaluate(() => [innerWidth, innerHeight])).toEqual([900, 560]);
    await bothPanes(app);
    await minimumNoteArea(app);
  });

  for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080]]) {
    test(`${width}x${height} to 900x560 retains actual 112px note body and canvas`, async ({ app }, info) => {
      await app.setViewportSize({ width, height });
      await bothPanes(app);
      await minimumNoteArea(app);
      await info.attach("initial-large-panel-chrome", {
        body: JSON.stringify(await measuredPanelChrome(app)), contentType: "application/json",
      });
      const initialImage = info.outputPath(`initial-note-area-${width}x${height}.png`);
      await app.screenshot({ path: initialImage, animations: "disabled", scale: "css" });
      await info.attach("initial-large-note-area", { path: initialImage, contentType: "image/png" });
      await app.setViewportSize({ width: 900, height: 560 });
      expect(await app.evaluate(() => [innerWidth, innerHeight])).toEqual([900, 560]);
      await expect(app.getByRole("region", { name: "Channel rack" })).toBeVisible();
      await expect(app.getByRole("region", { name: "Playlist", exact: true })).toBeInViewport();
      await minimumNoteArea(app);
    });
  }

  test("growing back after compact fitting restores notes and the Playlist", async ({ app }) => {
    const original = await fitFromLarge(app);
    expect(await noteHeight(app)).toBeLessThan(original);
    await app.setViewportSize({ width: 1920, height: 1080 });
    await minimumNoteArea(app);
    await expect.poll(() => noteHeight(app)).toBe(original);
    await expect(app.getByRole("region", { name: "Playlist", exact: true })).toBeInViewport();
  });

  test("arrow keys in compact notes never accumulate a hidden height change", async ({ app }) => {
    const original = await fitFromLarge(app);
    const rackHeight = await rackPaneHeight(app);
    const compactHeight = await noteHeight(app);
    for (let step = 0; step < 8; step++) await app.keyboard.press("ArrowDown");
    expect(await noteHeight(app)).toBe(compactHeight);
    expect(await rackPaneHeight(app)).toBe(rackHeight);
    await minimumNoteArea(app);
    await app.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(() => noteHeight(app)).toBe(original);
  });

  test("a compact note drag starts from the displayed grid after resize", async ({ app, mock }) => {
    await fitFromLarge(app);
    await settled(app);
    const key = Math.floor((await stats(app)).view.topKey) - 3;
    const start = await at(app, 240, key);
    const end = await at(app, 840, key);
    const before = await noteHeight(app);
    await app.mouse.move(start.x, start.y);
    await app.mouse.down();
    await app.mouse.move(end.x, end.y, { steps: 8 });
    await app.mouse.up();
    await expect.poll(async () => (await sessionNotes(mock))[0]?.[3]).toBe(key);
    expect(await noteHeight(app)).toBe(before);
    await minimumNoteArea(app);
  });

  test("a held channel preview survives resizing and stops on release", async ({ app, mock }) => {
    await app.setViewportSize({ width: 1280, height: 800 });
    await bothPanes(app);
    const name = app.getByRole("button", { name: /^Bass Init/ });
    await name.hover();
    await app.mouse.down();
    try {
      await expect.poll(async () => (await mock.calls("channel_note")).at(-1)?.args.on).toBe(true);
      await app.setViewportSize({ width: 900, height: 560 });
      await minimumNoteArea(app);
      const height = await rackPaneHeight(app);
      await app.mouse.move(400, 200, { steps: 4 });
      expect(await rackPaneHeight(app)).toBe(height);
    } finally {
      await app.mouse.up();
    }
    await expect.poll(async () => (await mock.calls("channel_note")).at(-1)?.args.on).toBe(false);
    await minimumNoteArea(app);
  });

  test("a zero-movement press on the compact rack preserves the large editor size", async ({ app }) => {
    const original = await fitFromLarge(app);
    const height = await rackPaneHeight(app);
    await app.getByRole("button", { name: /^Bass Init/ }).click();
    expect(await rackPaneHeight(app)).toBe(height);
    await minimumNoteArea(app);
    await app.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(() => noteHeight(app)).toBe(original);
  });

  test("velocity-lane fitting preserves its size and the usable area after growing back", async ({ app }) => {
    const original = await fitFromLarge(app);
    const roll = app.getByRole("region", { name: "Piano roll", exact: true });
    const toggleVelocity = async () => {
      await app.getByRole("button", { name: /^More/ }).click();
      await app.getByRole("menuitem", { name: "Velocity", exact: true }).click();
    };
    const before = await noteHeight(app);
    expect(await roll.locator(".roll-lane").evaluate((element) => element.getBoundingClientRect().height)).toBe(36);
    await toggleVelocity();
    await expect(roll.locator(".roll-lane")).toHaveCount(0);
    await minimumNoteArea(app);
    expect(await noteHeight(app)).toBeGreaterThan(before);
    await toggleVelocity();
    await expect(roll.locator(".roll-lane")).toHaveCount(1);
    await minimumNoteArea(app);
    expect(await noteHeight(app)).toBe(before);
    expect(await roll.locator(".roll-lane").evaluate((element) => element.getBoundingClientRect().height)).toBe(36);
    await app.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(() => noteHeight(app)).toBe(original);
  });

  test("short-height scrolling stays inside the workspace viewport", async ({ app }) => {
    await app.setViewportSize({ width: 900, height: 360 });
    await bothPanes(app);
    await minimumNoteArea(app);
    await app.setViewportSize({ width: 900, height: 320 });
    await minimumNoteArea(app);
    const viewport = app.locator(".panel-rack");
    await expect(viewport).toHaveCount(1);
    const pageScroll = await app.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
    expect(await viewport.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await viewport.hover();
    await app.mouse.wheel(0, 800);
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await app.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(pageScroll);
    await minimumNoteArea(app);
    await expect(app.getByLabel("Piano roll notes", { exact: true })).toBeInViewport({ ratio: 0.99 });
  });

  test("single-pane toggles preserve note minimum and both-pane operation", async ({ app }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    await bothPanes(app);
    await minimumNoteArea(app);
    await app.keyboard.press("F6");
    await expect(app.getByRole("region", { name: "Channel rack" })).toBeVisible();
    await expect(app.getByRole("button", { name: /^Bass Init/ })).toBeFocused();
    await expect(app.getByRole("region", { name: "Piano roll", exact: true })).toBeHidden();
    await expect(app.getByRole("region", { name: "Playlist", exact: true })).toBeInViewport();
    await bothPanes(app);
    await minimumNoteArea(app);
    await app.keyboard.press("F7");
    await expect(app.getByRole("region", { name: "Piano roll", exact: true })).toBeHidden();
    await expect(app.getByRole("region", { name: "Channel rack" })).toBeVisible();
    await bothPanes(app);
    await minimumNoteArea(app);
  });

  test("the compact note canvas supports draw, select, move and exact Undo", async ({ app, mock }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    await bothPanes(app);
    await minimumNoteArea(app);
    await settled(app);
    const key = Math.max(0, Math.min(127, Math.floor((await stats(app)).view.topKey) - 3));
    const draw = await at(app, 360, key);
    await app.mouse.click(draw.x, draw.y);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 240, 240, key]]);
    await settled(app);
    await tool(app, "Select").click();
    await settled(app);
    const from = await at(app, 360, key);
    const to = await at(app, 600, key);
    await app.mouse.move(from.x, from.y);
    await app.mouse.down();
    try {
      await app.mouse.move(to.x, to.y, { steps: 8 });
    } finally {
      await app.mouse.up();
    }
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 480, 240, key]]);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 240, 240, key]]);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
    await minimumNoteArea(app);
  });
});
