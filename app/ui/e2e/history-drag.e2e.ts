import { expect, project, soundsFor, test } from "./fixture";
import { openRoll } from "./rollHelpers";

test.use({ seed: { project: project(["Kick"]), files: soundsFor(["Kick"]), audioLog: [] } });

for (const open of [false, true]) {
  test("Undo and Redo publish under a later pointer press, roll open: " + open, async ({ app, mock }) => {
    if (open) await openRoll(app);
    const mute = app.getByRole("button", { name: "Mute Kick", exact: true });
    const slider = app.getByRole("slider", { name: "Kick volume", exact: true });
    await mute.click();
    await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
    for (const redo of [false, true]) {
      const shortcut = redo ? "ControlOrMeta+Shift+z" : "ControlOrMeta+z";
      const count = redo ? 2 : 1;
      await mock.eval("m => m.holdCommand('arrangement_history')");
      try {
        await app.keyboard.press(shortcut);
        await expect.poll(() => mock.calls("arrangement_history")).toHaveLength(count);
        await slider.hover();
        await app.mouse.down();
        await mock.eval("m => m.releaseCommand('arrangement_history')");
        await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(redo);
        await expect(mute).toHaveAttribute("aria-pressed", String(redo));
        await app.keyboard.press(redo ? "ControlOrMeta+z" : "ControlOrMeta+Shift+z");
        expect(await mock.calls("arrangement_history")).toHaveLength(count);
        await app.keyboard.press("Escape");
      } finally {
        await mock.eval("m => m.releaseCommand('arrangement_history')");
        await app.mouse.up();
      }
      await expect(mute).toHaveAttribute("aria-pressed", String(redo));
    }
  });
}
