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
