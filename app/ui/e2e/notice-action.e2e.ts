import { expect, project, soundsFor, test } from "./fixture";

const channels = ["Kick", "Snare"];
test.use({ seed: { project: project(channels), files: soundsFor(channels), audioLog: [] } });

test("keyboard opens output settings from a warning and returns to the previous control", async ({ app, mock }) => {
  const mute = app.getByRole("button", { name: "Mute Kick" });
  await mute.focus();
  await mock.emit("audio-event", { id: 20, kind: "no-device", message: "Output unavailable" });
  const messages = app.getByRole("status", { name: "Messages" });
  const action = messages.getByRole("button", { name: "Open Settings" });
  await expect(action).toBeVisible();
  await expect(mute).toBeFocused();
  await action.focus();
  await app.keyboard.press("Tab");
  await expect(messages.getByRole("button", { name: "Dismiss" })).toBeFocused();
  await app.keyboard.press("Shift+Tab");
  await app.keyboard.press("Enter");
  await expect(app.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(action).toHaveCount(0);
  await app.keyboard.press("Escape");
  await expect(mute).toBeFocused();
  expect(await mock.calls("transport_play")).toHaveLength(0);
});

test("an unsuccessful Open keeps a blocked Save as action available for the original project", async ({ app, mock }) => {
  await app.clock.install();
  await mock.emit("autosave-failed", "Autosave durability is unconfirmed: fixture");
  const messages = app.getByRole("status", { name: "Messages" });
  const save = messages.getByRole("button", { name: "Save as…" });
  await expect(save).toBeVisible();
  await mock.eval('m => { m.queueDialog("/qa/missing.grooviq"); m.holdCommand("project_open"); m.refuseNext("project_open", "qa-open-failed"); }');
  await app.keyboard.press("ControlOrMeta+o");
  await expect.poll(async () => (await mock.calls("project_open")).length).toBe(1);
  await app.clock.runFor(300);
  await expect(save).toBeVisible();
  await save.press("Enter");
  await expect(save).toBeFocused();
  expect(await mock.calls("plugin:dialog|save")).toHaveLength(0);
  await mock.eval('m => m.releaseCommand("project_open")');
  await expect(messages.getByText("qa-open-failed")).toBeVisible();
  await mock.eval('m => m.queueDialog("/qa/safe.grooviq")');
  await save.press("Enter");
  await expect.poll(async () => (await mock.view()).path).toBe("/qa/safe.grooviq");
  await expect(save).toHaveCount(0);
});

test("repeated output trouble leaves one action and the newest warning stays reachable", async ({ app, mock }) => {
  await app.setViewportSize({ width: 450, height: 340 });
  const messages = app.getByRole("status", { name: "Messages" });
  for (let id = 1; id <= 10; id++) await mock.emit("audio-event", { id, kind: "no-device", message: "offline" });
  const settings = messages.getByRole("button", { name: "Open Settings" });
  await expect(settings).toHaveCount(1);
  for (let id = 11; id <= 13; id++) {
    await mock.emit("audio-event", { id, kind: "silenced", message: `qa-${id} ${"trouble ".repeat(65)}` });
  }
  await expect(settings).toHaveCount(0);
  await expect(messages.getByRole("button", { name: "Dismiss" })).toHaveCount(3);
  await expect(messages).toBeInViewport({ ratio: 1 });
  await expect(messages.getByText(/^qa-13 /)).toBeInViewport({ ratio: 1 });
});
