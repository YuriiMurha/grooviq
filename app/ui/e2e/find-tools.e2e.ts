import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test } from "./fixture";
import { nextFrame, sessionNotes, twoChannels } from "./rollHelpers";

const scene = project(["Kick"], {}, { nextId: 5, arrangement: {
  tracks: [{ id: 2, name: "Hits and percussion from the intro", color: 2, mute: false }],
  clips: [], audioAssets: [], loopRegion: null,
} });
test.use({ seed: { project: scene, files: soundsFor(["Kick"]) } });

test("the empty hint leaves the track name and the first click clear", async ({ app }, info) => {
  const hint = app.locator(".playlist-empty");
  const grid = app.getByRole("application", { name: "Playlist clips" });
  await expect(grid).toHaveAttribute("aria-disabled", "false");
  await app.evaluate(() => { document.documentElement.dataset.theme = "slate-system"; });
  let order: string[] | undefined;
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    await nextFrame(app);
    await expect(hint).toBeInViewport();
    const area = (await hint.boundingBox())!;
    const name = (await app.locator(".playlist-track-name").first().boundingBox())!;
    const box = (await grid.boundingBox())!;
    expect.soft(area.x >= name.x + name.width + 8 || area.y >= name.y + name.height + 8).toBe(true);
    expect.soft(area.y + area.height).toBeLessThanOrEqual(box.y + box.height + 1);
    await app.screenshot({ path: info.outputPath(`empty-${width}.png`), scale: "css" });
    await find(app, "tool");
    await expect(result(app)).toBeVisible();
    const tools = await app.locator(".find-name").allTextContents();
    order ??= tools;
    expect.soft(tools).toEqual(order);
    await app.screenshot({ path: info.outputPath(`tools-${width}.png`), scale: "css" });
    await app.keyboard.press("Escape");
  }
  const area = (await hint.boundingBox())!;
  await app.mouse.click(area.x + 10, area.y + area.height / 2);
  await expect(hint).toBeHidden();
  await expect(app.locator(".playlist-status [role=status]")).toHaveText("1 clips");
});

const box = (page: Page) => page.getByRole("combobox", { name: "Find anything" });
const result = (page: Page) => page.getByRole("dialog", { name: "Find anything" }).getByRole("option").first();
async function find(page: Page, query: string) {
  await page.keyboard.press(await page.evaluate(() => /^Mac/.test(navigator.platform) ? "Meta+k" : "Control+k"));
  await expect(box(page)).toBeFocused();
  await box(page).fill(query);
}
async function run(page: Page, query: string) {
  await find(page, query);
  await expect(result(page)).toHaveAttribute("aria-disabled", "false");
  await box(page).press("Enter");
  await expect(box(page)).toBeHidden();
}

test.describe("Note tools", () => {
  test.use({ seed: { project: twoChannels([{ id: 1, channel: 1, tick: 100, length: 240, velocity: 0.8, key: 60 }]) } });

  test("a closed roll cannot edit notes, reveal opens it, and Delete only changes tools", async ({ app, mock }) => {
    const grid = app.getByRole("group", { name: "Piano roll note grid" });
    const before = await sessionNotes(mock);
    await find(app, "quantize");
    await expect(result(app)).toHaveAttribute("aria-disabled", "true");
    await box(app).press("Enter");
    await expect(box(app)).toBeFocused();
    await expect(grid).toBeHidden();
    await box(app).press("Shift+Enter");
    await expect(grid).toBeVisible();
    expect(await sessionNotes(mock)).toEqual(before);
    await run(app, "quantize");
    await expect.poll(async () => (await sessionNotes(mock))[0][1]).toBe(0);
    await app.keyboard.press("F6");
    await run(app, "delete tool");
    await expect(grid).toBeFocused();
    expect(await sessionNotes(mock)).toHaveLength(1);
    await run(app, "chord");
    await expect(app.getByRole("dialog", { name: "Chord" })).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(grid).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(grid).toBeHidden();
  });
});

test("hidden Playlist actions cannot edit the selected clip", async ({ app, mock }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const canvas = app.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await canvas.click({ position: { x: 45, y: 30 } });
  await expect(app.getByRole("button", { name: "Duplicate clip" })).toBeEnabled();
  await app.keyboard.press("F7");
  await expect(canvas).toBeHidden();
  await find(app, "duplicate clip");
  await expect(result(app)).toHaveAttribute("aria-disabled", "true");
  await box(app).press("Enter");
  await expect(box(app)).toBeFocused();
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  await box(app).press("Shift+Enter");
  await expect(canvas).toBeVisible();
  await run(app, "duplicate clip");
  await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(2);
  await run(app, "slice tool clips");
  await expect(canvas).toBeFocused();
});

test("opening a folder focuses Sounds and Escape returns to the narrow rail", async ({ app }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  await app.evaluate(() => {
    const shell = (window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string, args: unknown): Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders:
        ["Kit", "Hats"].map((name, i) => ({ id: i + 1, revision: "1", status: "ready", sounds: 0, name, limits: [], unreadable: 0 })) };
      if (cmd === "library_search") return { revision: "1", next: null, hits: [] };
      return invoke(cmd, args);
    };
  });
  await run(app, "add folder");
  await expect(app.locator(".sb-picker")).toBeVisible();
  await app.keyboard.press("Escape");
  await run(app, "open folder hats");
  const search = app.getByRole("textbox", { name: "Search sounds" });
  await expect(search).toBeFocused();
  await expect(app.locator(".sb-picker")).toHaveText("Hats");
  await app.keyboard.press("Escape");
  await expect(search).toBeHidden();
});

async function mixerFixture(app: Page) {
  return await app.evaluateHandle(() => {
    const w = window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string, args: Record<string, unknown>): Promise<unknown> };
      __grooviqMock: { state: { generation: number } };
    };
    const host = w.__TAURI_INTERNALS__, invoke = host.invoke;
    let destination = 7, revision = 1;
    let pause = false;
    let release: (() => void) | undefined;
    const edits: number[] = [];
    const created: string[] = [];
    const read = () => ({
      generation: w.__grooviqMock.state.generation, revision, effects: ["reverb", "algorithmic_reverb", "shimmer_reverb"],
      unsupported: {}, routeInputs: null, sources: [{ source: { channel: 1 }, name: "Kick", instrument: "sampler" }],
      mixer: { mode: "routed", nextTrackId: 9 + created.length, nextInsertId: 1, nextSendId: 1, sends: [], sidechains: [],
        sources: destination ? [{ source: { channel: 1 }, destination }] : [],
        tracks: ["Master", "Drums", "Room", ...created].map((name, i) => ({ id: i ? i + 6 : 0, name, output: i ? 0 : null,
          level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] })) },
    });
    host.invoke = async (cmd, args) => {
      if (cmd === "mixer_view") {
        if (pause) { pause = false; await new Promise<void>(resolve => { release = resolve; }); }
        return read();
      }
      if (cmd === "mixer_meter") return null;
      if (cmd !== "mixer_edit") return invoke(cmd, args);
      const { edit } = JSON.parse(String(args.requestJson));
      if (edit.kind === "createTrack") {
        created.push(edit.name);
        revision++;
        return { status: "applied", changed: true, state: read(), message: null, createdIds: [{ kind: "track", id: 9 }] };
      }
      if (edit.kind !== "addInsert" || edit.effectId !== "reverb") throw new Error("Unexpected edit");
      edits.push(edit.track);
      revision++;
      return { status: "applied", changed: true, state: read(), message: null, createdIds: [] };
    };
    return { created, route(id: number) { destination = id; revision++; }, edits,
      hold() { pause = true; }, waiting() { return !!release; }, resume() { pause = false; release?.(); } };
  });
}

test("Add track opens the Mixer and creates the visible track once", async ({ app }) => {
  const change = await mixerFixture(app);
  await run(app, "add track");
  await expect.poll(() => change.evaluate(state => state.created.length)).toBe(1);
  const name = await change.evaluate(state => state.created[0]);
  await expect(app.getByRole("region", { name: "Mixer", exact: true }).getByRole("button", { name, exact: true })).toBeVisible();
});

test("Show where reaches the loop ruler and every offered editor target is visible", async ({ app }) => {
  await mixerFixture(app);
  await app.keyboard.press("F7");
  await expect(app.getByRole("group", { name: "Piano roll note grid" })).toBeVisible();
  await run(app, "loop region");
  await expect(app.getByRole("group", { name: "Playlist loop ruler" })).toBeFocused();
  for (const mixer of [false, true]) {
    if (mixer) {
      await app.keyboard.press("F9");
      await expect(app.locator(".mx-inspector")).toBeVisible();
    }
    const broken = await app.evaluate(() => (window as unknown as { __findMissingTargets(): string[] }).__findMissingTargets());
    expect(broken).toEqual([]);
  }
});

test("moving to another result cancels the effect check", async ({ app }) => {
  const change = await mixerFixture(app);
  await find(app, "reverb");
  await expect(result(app)).toContainText("Drums");
  await change.evaluate(state => state.hold());
  await box(app).press("Enter");
  await expect.poll(() => change.evaluate(state => state.waiting())).toBe(true);
  await expect(app.getByRole("dialog").getByRole("status")).toContainText(/checking/i);
  await box(app).press("ArrowDown");
  await change.evaluate(state => state.resume());
  await nextFrame(app);
  expect(await change.evaluate(state => state.edits)).toEqual([]);
  await expect(box(app)).toBeFocused();
});

test("inserts only on the newly confirmed route, then uses the open Mixer's selected strip", async ({ app }) => {
  const change = await mixerFixture(app);
  await find(app, "reverb");
  await expect(result(app)).toContainText("Drums");
  await change.evaluate(state => state.hold());
  await box(app).press("Enter");
  await expect.poll(() => change.evaluate(state => state.waiting())).toBe(true);
  await app.keyboard.press("Escape");
  // A new search can have the same row. The old request must not act on it.
  await find(app, "reverb");
  await expect(result(app)).toContainText("Drums");
  await change.evaluate(state => state.resume());
  await nextFrame(app);
  expect(await change.evaluate(state => state.edits)).toEqual([]);
  await change.evaluate(state => state.route(8));
  await box(app).press("Enter");
  await expect(result(app)).toContainText("Room");
  expect(await change.evaluate(state => state.edits)).toEqual([]);
  await box(app).press("Enter");
  await expect.poll(() => change.evaluate(state => state.edits)).toEqual([8]);
  await change.evaluate(state => state.route(0));
  await find(app, "reverb");
  await expect(result(app)).toHaveAttribute("aria-disabled", "true");
  await app.keyboard.press("Escape");
  await find(app, "add an effect");
  await expect(result(app)).toHaveAttribute("aria-disabled", "true");
  await box(app).press("Shift+Enter");
  await expect(app.locator(".mx-inspector .find-ring")).toBeVisible();
  await app.keyboard.press("F9");
  await change.evaluate(state => state.route(8));
  await run(app, "add an effect");
  await expect(app.getByRole("listbox", { name: "Insert chain" })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(app.getByRole("listbox", { name: "Insert chain" })).toBeHidden();
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  await mixer.getByRole("button", { name: "Drums", exact: true }).click();
  await run(app, "reverb");
  await expect.poll(() => change.evaluate(state => state.edits)).toEqual([8, 7]);
});
