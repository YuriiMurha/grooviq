import { expect, project, soundsFor, test } from "./fixture";
import { nextFrame } from "./rollHelpers";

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
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    await nextFrame(app);
    await expect(hint).toBeInViewport();
    const area = (await hint.boundingBox())!;
    const name = (await app.locator(".playlist-track-name").first().boundingBox())!;
    const box = (await grid.boundingBox())!;
    expect.soft(area.x >= name.x + name.width + 8 || area.y >= name.y + name.height + 8).toBe(true);
    expect.soft(area.y + area.height).toBeLessThanOrEqual(box.y + box.height + 1);
    await app.screenshot({ path: info.outputPath(`empty-${width}.png`) });
  }
  const area = (await hint.boundingBox())!;
  await app.mouse.click(area.x + 10, area.y + area.height / 2);
  await expect(hint).toBeHidden();
  await expect(app.locator(".playlist-status [role=status]")).toHaveText("1 clips");
});
