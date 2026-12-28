import { expect, project, soundsFor, test } from "./fixture";

const kit = ["Kick", "Snare"];
const failure = "The backup drive is full.";
const seed = { project: project(kit), files: soundsFor(kit), audioLog: [] };

test.use({ seed });

test("Save as hides a failure until the next edit, and a successful backup clears it", async ({ app, mock }) => {
  const button = app.getByRole("button", { name: "Autosave failed" });
  const messages = app.getByRole("status", { name: "Messages" });
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await mock.emit("autosave-failed", failure);
  await mock.emit("autosave-failed", failure);
  await expect(messages.getByRole("button")).toHaveCount(1);
  await messages.getByRole("button").click();
  await expect(button).toBeVisible();
  await button.press("Enter");
  await app.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await button.press("Enter");
  await mock.eval("m => m.queueDialog('/qa/projects/Safe copy.grooviq')");
  await expect(app.getByRole("dialog").getByRole("button", { name: /Save as/ })).toBeFocused();
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await mock.view()).dirty).toBe(false);
  await expect(button).toHaveCount(0);
  await app.getByRole("button", { name: "Mute Snare" }).click();
  await expect(button).toBeVisible();

  await button.focus();
  await mock.eval("m => m.autosave()");
  await expect(button).toHaveCount(0);
  await expect(app.getByRole("button", { name: "Safe copy" })).toBeFocused();
  await mock.emit("autosave-failed", failure);
  await expect(messages.getByRole("button")).toHaveCount(1);
  await expect(button).toBeVisible();
});

test.describe("retained backup health", () => {
  test.use({ seed: { ...seed, autosave: { failure } } });
  test("a retained failure returns on edit and clears even with its explanation open", async ({ app, mock }) => {
    const button = app.getByRole("button", { name: "Autosave failed" });
    await app.getByRole("status", { name: "Messages" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(button).toHaveCount(0);
    await app.getByRole("button", { name: "Mute Kick" }).click();
    await expect(button).toBeVisible();
    await button.press("Enter");
    await mock.eval("m => m.autosave()");
    await expect(button).toHaveCount(0);
    await expect(app.getByRole("dialog")).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(app.getByRole("button", { name: "QA beat" })).toBeFocused();
    expect(await mock.calls("project_save_as")).toHaveLength(0);
  });
});

test.describe("backups disabled for the window", () => {
  test.use({ seed: { ...seed, autosave: { disabled: "Another session owns the recovery directory." } } });
  test("the disabled sign stays available in a clean or edited project", async ({ app }) => {
    const button = app.getByRole("button", { name: "Autosave off" });
    await expect(button).toBeVisible();
    await app.getByRole("button", { name: "Mute Kick" }).click();
    await button.press("Enter");
    await expect(app.getByRole("dialog")).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(button).toBeFocused();
  });
});

test("leaving the warning for the page does not pull focus back on backup", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await mock.emit("autosave-failed", failure);
  const warning = app.getByRole("button", { name: "Autosave failed" });
  await warning.focus();
  await warning.blur();
  await mock.eval("m => m.autosave()");
  await expect(warning).toHaveCount(0);
  await expect(app.getByRole("button", { name: "QA beat" })).not.toBeFocused();
});

test.describe("wide labels in the small window", () => {
  const name = "Long arrangement with several alternate endings";
  test.use({ viewport: { width: 900, height: 560 }, seed: {
    ...seed, project: { ...seed.project, name }, outputName: "Studio interface with a long output name",
  } });

  test("the warning leaves the project, playback controls and full meter in view", async ({ app, mock }) => {
    const meter = app.getByRole("img", { name: "Master level meter" });
    await expect(meter).toBeInViewport({ ratio: 1 });
    const width = (await meter.boundingBox())!.width;
    await app.getByRole("button", { name: "Mute Kick" }).click();
    await mock.emit("autosave-failed", failure);
    await expect(app.getByRole("button", { name: "Autosave failed" })).toBeInViewport({ ratio: 1 });
    await expect(app.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
    await expect(app.getByRole("button", { name: "Play", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(meter).toBeInViewport({ ratio: 1 });
    expect((await meter.boundingBox())!.width).toBe(width);
  });
});
