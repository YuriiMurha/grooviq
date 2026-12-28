import { expect, project, soundsFor, test } from "./fixture";
import { openRoll } from "./rollHelpers";

const names = ["Kick", "Snare", "Hat"];
test.use({
  seed: { project: project(names), files: soundsFor(names) },
  launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] },
});

test("one complete track fits beside Notes at the exact limit with a classic scrollbar", async ({ app, browserName }) => {
  test.skip(browserName !== "chromium", "The Chromium launch option enables classic scrollbars in headless mode.");
  await app.setViewportSize({ width: 1280, height: 1200 });
  await app.addStyleTag({ content: `
    .playlist-scroll { overflow-x: scroll; scrollbar-color: auto; }
    .playlist-scroll::-webkit-scrollbar { width: 17px; height: 17px; }
    .playlist-scroll::-webkit-scrollbar-thumb { background: currentColor; }
  ` });
  await app.evaluate(() => document.fonts.ready.then(() => true));
  await openRoll(app);
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const tracks = playlist.locator(".playlist-scroll");
  const barHeight = () => tracks.evaluate((el: HTMLElement) => el.offsetHeight - el.clientHeight);
  await expect.poll(barHeight).toBe(17);
  const threshold = await tracks.evaluate((el: HTMLElement) => {
    const area = el.closest(".pattern-workspace-content")!;
    const rack = area.querySelector(".rack")!.getBoundingClientRect();
    const panel = el.closest(".playlist")!.getBoundingClientRect();
    const controls = el.getBoundingClientRect().top - panel.top;
    // The rack and one track share one half. Notes keep the other half.
    const lower = Math.ceil(controls + 64 + (el.offsetHeight - el.clientHeight) + 1);
    return innerHeight - area.clientHeight + 2 * (Math.ceil(rack.height) + lower);
  });
  await app.setViewportSize({ width: 1280, height: threshold });
  await expect(playlist).toBeVisible();
  await expect.poll(barHeight).toBe(17);
  await expect.poll(() => tracks.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(64);
  await expect(tracks).toBeInViewport({ ratio: 0.99 });
  await app.setViewportSize({ width: 1280, height: threshold - 1 });
  await expect(playlist).toBeHidden();
  await app.setViewportSize({ width: 1280, height: threshold });
  await expect(playlist).toBeVisible();
  await expect.poll(barHeight).toBe(17);
  await expect.poll(() => tracks.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(64);
});

test("the same 640 px window keeps the Playlist when tall and folds it when short", async ({ app }) => {
  await app.setViewportSize({ width: 640, height: 1000 });
  await openRoll(app);
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  await expect(playlist).toBeVisible();
  await app.setViewportSize({ width: 640, height: 400 });
  await expect(playlist).toBeHidden();
  await app.setViewportSize({ width: 640, height: 1000 });
  await expect(playlist).toBeVisible();
});
