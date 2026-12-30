import type { Locator, Page } from "@playwright/test";
import type { ProjectView } from "../src/api/project";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { expect, project, soundsFor, test, workspaceReady, type Mock } from "./fixture";
import { openLibrary, type Host } from "./soundLibrary";

const loop = "/qa/Break.WAV";
const broken = "/qa/Broken.wav";
const other = "/qa/another.grooviq";
const names = ["Kick", "Clap", "Hat", "Bass"];
test.use({ reducedMotion: "reduce", deviceScaleFactor: 2, seed: {
  project: project(names, { 1: [0, 4, 8, 12], 2: [4, 12], 3: [2, 6, 10, 14] }),
  files: { ...soundsFor([...names, "Bell", "Rim"]), [loop]: { kind: "sample" }, [broken]: { kind: "text" },
    [other]: { kind: "project", project: project(["Rim"]) } },
} });

type Point = { x: number; y: number };
const target = (app: Page) => app.getByText("Open in Sampler", { exact: true });
const rack = (app: Page) => app.getByRole("region", { name: "Channel rack" });
const editor = (app: Page) => app.getByRole("dialog", { name: / sampler$/ });
async function center(locator: Locator): Promise<Point> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function file(app: Page, mock: Mock, type: "enter" | "over" | "drop", at: Point, paths = [loop]) {
  const ratio = await app.evaluate(() => /^win/i.test(navigator.platform) ? devicePixelRatio : 1);
  const position = { x: at.x * ratio, y: at.y * ratio };
  await mock.eval(`m => m.emit("tauri://drag-${type}", ${JSON.stringify({ position, paths })})`);
}

// Neither the rack's current order nor the order in the command reply identifies the new sound.
async function reverseReply(app: Page, command: "channel_add" | "library_commit_placement") {
  await app.evaluate(command => {
    const shell = (window as unknown as Host).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (cmd, args) => {
      const reply = await invoke(cmd, args);
      if (cmd === command) {
        const view = command === "channel_add" ? reply as ProjectView : (reply as { view: ProjectView }).view;
        view.channels.reverse();
      }
      return reply;
    };
  }, command);
}

for (const theme of ["riso", "slate-system"]) for (const width of [1280, 640]) {
  test(`one file opens its own sampler without shifting the rack in ${theme} at ${width}`, async ({ app, mock }, info) => {
    await app.setViewportSize({ width, height: width === 640 ? 560 : 800 });
    await app.evaluate(({ key, theme }) => localStorage.setItem(key, theme), { key: THEME_PREFERENCE_KEY, theme });
    await app.reload();
    await workspaceReady(app);
    await expect(app.locator("html")).toHaveAttribute("data-theme", theme);
    await app.evaluate(() => document.fonts.ready.then(() => true));
    await reverseReply(app, "channel_add");
    const row = rack(app).getByRole("group", { name: "Kick", exact: true });
    const before = await row.boundingBox();
    await expect(target(app)).toBeHidden();
    await file(app, mock, "enter", await center(row));
    await expect(target(app)).toBeVisible();
    const point = await center(target(app));
    const box = (await target(app).boundingBox())!;
    const area = (await rack(app).boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
    expect(box.x + box.width).toBeLessThanOrEqual(area.x + area.width);
    expect(box.x).toBeGreaterThan(area.x + area.width / 2);
    await file(app, mock, "over", point);
    expect(await row.boundingBox()).toEqual(before);
    await info.attach(`drop-${theme}-${width}`, { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
    await file(app, mock, "drop", point);
    await expect(target(app)).toBeHidden();
    await expect(app.getByRole("dialog", { name: "Break sampler" })).toBeVisible();
    expect(await mock.calls("channel_add")).toHaveLength(1);
    await app.keyboard.press("Escape");
    await expect(editor(app)).toHaveCount(0);
    await expect(rack(app).getByRole("button", { name: /^Break / })).toBeFocused();
  });
}

test("a plain drop, a batch and a non-audio drag never open a sampler", async ({ app, mock }) => {
  const row = await center(rack(app).getByRole("group", { name: "Kick", exact: true }));
  await file(app, mock, "enter", row);
  await expect(target(app)).toBeVisible();
  const point = await center(target(app));
  await file(app, mock, "drop", row);
  await expect.poll(async () => (await mock.view()).channels.length).toBe(5);
  for (const paths of [[loop, "/qa/sounds/Rim.wav"], ["/qa/Readme.txt"]]) {
    await file(app, mock, "enter", point, paths);
    await expect(target(app)).toBeHidden();
    await file(app, mock, "drop", point, paths);
  }
  await expect.poll(async () => (await mock.calls("channel_add")).length).toBe(4);
  expect((await mock.view()).channels.map(c => c.name)).toEqual([...names, "Break", "Break", "Rim"]);
  await expect(editor(app)).toHaveCount(0);
});

test("leaving, Escape and project replacement retire the file target", async ({app, mock}) => {
  const point = await center(rack(app).getByRole("group", { name: "Kick", exact: true }));
  await file(app, mock, "enter", point);
  await expect(target(app)).toBeVisible();
  const drop = await center(target(app));
  await file(app, mock, "over", { x: 1, y: 1 });
  await expect(target(app)).toBeHidden();
  await file(app, mock, "over", point);
  await expect(target(app)).toBeVisible();
  await mock.eval('m => m.emit("tauri://drag-leave", null)');
  await expect(target(app)).toBeHidden();
  for (const key of ["Escape", "ControlOrMeta+o"]) {
    await file(app, mock, "enter", drop);
    await expect(target(app)).toBeVisible();
    if (key !== "Escape") await mock.eval(`m => m.queueDialog("${other}")`);
    await app.keyboard.press(key);
    if (key !== "Escape") await expect.poll(async () => (await mock.view()).path).toBe(other);
    await expect(target(app)).toBeHidden();
    await file(app, mock, "over", drop);
    await file(app, mock, "drop", drop);
  }
  await expect(target(app)).toBeHidden();
  expect(await mock.calls("channel_add")).toHaveLength(0);
  await expect(editor(app)).toHaveCount(0);
});

test("an unreadable file reports its loader error without opening a different row", async ({ app, mock }) => {
  await file(app, mock, "enter", await center(rack(app)), [broken]);
  await expect(target(app)).toBeVisible();
  await file(app, mock, "drop", await center(target(app)), [broken]);
  await expect(app.getByRole("status", { name: "Messages" })).toContainText("Broken.wav");
  await expect(editor(app)).toHaveCount(0);
  expect((await mock.view()).channels.map(c => c.name)).toEqual(names);
});

async function dragBell(app: Page) {
  await app.getByRole("option", { name: /Bell/ }).hover();
  await app.mouse.down();
  const rackPoint = await center(rack(app).getByRole("group", { name: "Kick", exact: true }));
  await app.mouse.move(rackPoint.x, rackPoint.y, { steps: 6 });
  await expect(target(app)).toBeVisible();
  const point = await center(target(app));
  await app.mouse.move(point.x, point.y);
}

test("a Sounds drop opens the returned channel after an intervening addition", async ({app, mock}) => {
  await openLibrary(app, "prepare");
  await reverseReply(app, "library_commit_placement");
  await dragBell(app);
  await app.mouse.up();
  await expect(target(app)).toBeHidden();
  await app.waitForFunction(() => (window as unknown as Host).probe.preparing);
  await mock.eval(`m => m.drag(["${loop}"], true, { x: 1, y: 1 })`);
  await expect.poll(async () => (await mock.view()).channels.length).toBe(5);
  await expect(editor(app)).toHaveCount(0);
  await app.evaluate(() => (window as unknown as Host).probe.release?.());
  await expect(app.getByRole("dialog", { name: "Bell sampler" })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(rack(app).getByRole("button", { name: /^Bell / })).toBeFocused();
});

test("a narrow Sounds drag can leave, cancel, then open a fresh sampler", async ({ app, mock }) => {
  await openLibrary(app);
  await app.setViewportSize({width: 640, height: 560});
  for (const cancel of [true, false]) {
    await app.getByRole("button", { name: "Sounds", exact: true }).click();
    await dragBell(app);
    if (cancel) {
      await app.mouse.move(2, 2);
      await expect(target(app)).toBeHidden();
      await app.keyboard.press("Escape");
    }
    await app.mouse.up();
    await expect(target(app)).toBeHidden();
    if (cancel) expect(await mock.calls("channel_add")).toHaveLength(0);
  }
  await expect(app.getByRole("dialog", { name: "Bell sampler" })).toBeVisible();
  expect(await mock.calls("channel_add")).toHaveLength(1);
});
