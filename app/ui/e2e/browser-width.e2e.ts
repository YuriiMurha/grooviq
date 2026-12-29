import { expect, project, soundsFor, test, workspaceReady } from "./fixture";

const channels = ["Kick", "Rim", "Snare", "Hat"];
test.use({ seed: { project: project(channels), files: soundsFor(channels) } });

test("the browser remembers an explicit width but yields to the rack and the narrow overlay", async ({ app, mock }) => {
  const grip = app.getByRole("separator", { name: "Sound browser width" });
  const panel = app.getByRole("complementary", { name: "Sound browser" });
  const width = () => panel.evaluate(node => node.parentElement!.getBoundingClientRect().width);
  await expect(grip).toBeVisible();
  expect(await width()).toBe(240);
  await grip.press("ArrowRight");
  await grip.press("Shift+ArrowRight");
  await expect.poll(width).toBe(251);
  await grip.press("ArrowLeft");
  await expect.poll(width).toBe(250);
  await grip.press("End");
  await expect.poll(width).toBe(400);
  await app.setViewportSize({ width: 1140, height: 800 });
  await expect.poll(width).toBe(380);
  // Dragging against the temporary stop must not erase the wider preference.
  await grip.hover();
  await app.mouse.down();
  await app.mouse.move(450, 300);
  await app.mouse.up();
  await app.setViewportSize({ width: 1040, height: 800 });
  await expect.poll(width).toBeLessThan(320);
  await expect.poll(() => app.locator(".rack-grid").evaluate(grid => grid.scrollWidth - grid.clientWidth)).toBe(0);
  await app.setViewportSize({ width: 900, height: 560 });
  await expect(grip).toHaveCount(0);
  await app.getByRole("button", { name: "Sounds", exact: true }).click();
  await expect(panel).toBeVisible();
  expect((await panel.boundingBox())!.width).toBe(240);
  await app.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(width).toBe(400);
  await app.reload();
  await workspaceReady(app);
  await expect.poll(width).toBe(400);
  await grip.press("Home");
  await expect.poll(width).toBe(240);
  expect(await mock.eval("m => [m.view().dirty, m.view().projectCanUndo]")).toEqual([false, false]);
});

test("capture previews a width, Escape cancels it, and double-click resets it", async ({ app }) => {
  const grip = app.getByRole("separator", { name: "Sound browser width" });
  const width = () => app.locator(".rack").evaluate(rack => rack.getBoundingClientRect().left);
  const drag = async (delta: number) => {
    const box = (await grip.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await app.mouse.move(x, y);
    await app.mouse.down();
    await app.mouse.move(x + delta, y + 30, { steps: 5 });
  };
  await expect(grip).toBeVisible();
  const start = await width();
  await drag(80);
  await expect.poll(width).toBe(start + 80);
  await app.mouse.up();
  await drag(120);
  await expect.poll(width).toBe(start + 160);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect.poll(width).toBe(start + 80);
  await app.reload();
  await workspaceReady(app);
  await expect.poll(width).toBe(start + 80);
  await grip.dblclick();
  await expect.poll(width).toBe(start);
  await app.reload();
  await workspaceReady(app);
  await expect.poll(width).toBe(start);
});

test.describe("a clip at bar one", () => {
  const song = project(channels, { 1: [0, 4] }, { nextId: 7, arrangement: {
    tracks: [{ id: 5, name: "Drums", color: 2, mute: false }],
    clips: [{ id: 6, track: 5, name: "Beat", startTick: 0, muted: false,
      content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } }],
    audioAssets: [], loopRegion: null,
  } });
  test.use({ seed: { project: song, files: soundsFor(channels) } });

  test("the browser grip leaves the clip start available three pixels into the Playlist", async ({ app, mock }) => {
    const canvas = app.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    const box = (await canvas.boundingBox())!;
    await app.mouse.click(box.x + 80, box.y + 32);
    await app.mouse.move(box.x + 3, box.y + 32);
    await app.mouse.down();
    await app.mouse.move(box.x + 51, box.y + 32, { steps: 6 });
    await app.mouse.up();
    await expect.poll(() => mock.eval("m => m.state.project.arrangement.clips[0]")).toMatchObject({
      startTick: 960, content: { offsetTick: 960, lengthTicks: 2880 },
    });
    expect((await canvas.boundingBox())!.x).toBe(box.x);
  });
});
