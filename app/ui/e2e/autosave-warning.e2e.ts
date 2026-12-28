import { expect, project, soundsFor, test } from "./fixture";

const kit = ["Kick", "Snare"];
const failure = "The backup drive is full.";
const seed = { project: project(kit), files: soundsFor(kit), audioLog: [] };

test.use({ seed });

test("one warning survives dismissal and Save as until the next successful autosave", async ({ app, mock }) => {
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
  await app.getByRole("dialog").getByRole("button", { name: /Save as/ }).press("Enter");
  await expect.poll(async () => (await mock.view()).dirty).toBe(false);
  await expect(button).toBeVisible();
  await mock.emit("autosave-failed", failure);
  await expect(messages.getByRole("button")).toHaveCount(0);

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
  test("a failure before startup survives a toast timeout and clears even with its explanation open", async ({ app, mock }) => {
    const button = app.getByRole("button", { name: "Autosave failed" });
    await expect(button).toBeVisible();
    await expect(app.getByRole("status", { name: "Messages" }).getByRole("button")).toHaveCount(0, { timeout: 10000 });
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
  test("success cannot clear a disabled window", async ({ app, mock }) => {
    const button = app.getByRole("button", { name: "Autosave off" });
    await expect(button).toBeVisible();
    await mock.eval("m => m.autosave()");
    await button.press("Enter");
    await expect(app.getByRole("dialog")).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(button).toBeFocused();
  });
});
