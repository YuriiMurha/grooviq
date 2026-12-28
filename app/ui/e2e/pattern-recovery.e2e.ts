import { expect, project, soundsFor, test } from "./fixture";
import { choosePickerOption, pickerButton } from "./listPickerHelpers";

for (const flow of ["New", "Open", "Restore"] as const) {
  for (const mode of ["Pattern", "Song"] as const) {
    test.describe(`failed ${flow} in ${mode} mode`, () => {
      const scene = project(["Kick"], {}, { playMode: mode === "Pattern" ? "pattern" : "song" });
      test.use({ seed: { project: scene, files: soundsFor(["Kick"]),
        recovery: flow === "Restore" ? { savedAt: 1000, original: "/qa/prior.grooviq", project: scene } : null } });
      test("keeps the surviving mode and allows switching it", async ({ app, mock }) => {
        const picker = pickerButton(app, "Playback mode");
        const command = flow === "New" ? "project_new" : flow === "Open" ? "project_open" : "recovery_restore";
        if (flow === "Restore") {
          await expect(app.getByRole("dialog", { name: "Restore your project?" })).toBeVisible();
          await expect.poll(async () => (await mock.calls("arrangement_view")).length).toBeGreaterThan(0);
        } else {
          await expect(picker).toHaveAccessibleName(`Playback mode: ${mode}`);
          await expect(picker).toBeEnabled();
        }
        const generation = (await mock.view()).generation;
        await mock.eval(`m => { m.holdCommand('${command}'); m.refuseNext('${command}', 'Failed ${flow} fixture'); }`);
        if (flow === "Open") await mock.eval("m => m.queueDialog('/qa/damaged.grooviq')");
        try {
          if (flow === "Restore") await app.getByRole("button", { name: "Restore", exact: true }).click();
          else await app.keyboard.press(flow === "Open" ? "ControlOrMeta+o" : "ControlOrMeta+n");
          await expect.poll(async () => (await mock.calls(command)).length).toBe(1);
          await expect(picker).toBeDisabled();
        } finally {
          await mock.eval(`m => m.releaseCommand('${command}')`);
        }
        await expect(app.getByRole("status", { name: "Messages" })).toContainText(`Failed ${flow} fixture`);
        expect((await mock.view()).generation).toBe(generation);
        const rail = app.getByRole("complementary", { name: "Patterns" });
        await expect(rail).toHaveAttribute("aria-busy", "false");
        await expect(rail.getByRole("button", { name: "Pattern 1", exact: true })).toHaveAttribute("aria-current", "true");
        await expect(picker).toHaveAccessibleName(`Playback mode: ${mode}`);
        await expect(picker).toBeEnabled();
        const next = mode === "Song" ? "Pattern" : "Song";
        await choosePickerOption(app, "Playback mode", next);
        await expect(picker).toHaveAccessibleName(`Playback mode: ${next}`);
        await expect(picker).toBeEnabled();
        expect(await mock.eval("m => m.state.project.playMode")).toBe(next.toLowerCase());
        expect(await mock.calls("transport_play")).toHaveLength(0);
      });
    });
  }
}

test.describe("pattern publication", () => {
  test.use({ seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) } });

  test("a note received during create survives and the new pattern becomes available", async ({ app, mock }) => {
    const rail = app.getByRole("complementary", { name: "Patterns" });
    const length = app.getByRole("spinbutton", { name: "Pattern length" });
    await expect(rail).toHaveAttribute("aria-busy", "false");
    await expect(length).toHaveValue("16");
    await mock.eval("m => m.holdReply('pattern_edit')");
    try {
      await rail.getByRole("button", { name: "New", exact: true }).click();
      await expect.poll(() => mock.eval("m => m.workspaceSnapshot().patterns.length")).toBe(2);
      await mock.eval("m => m.addNote({ channel: 1, tick: 4800, length: 240, key: 70, velocity: 0.8 })");
      // The note in the second bar has reached the rack before the older bank reply.
      await expect(length).toHaveValue("32");
      await expect(rail).toHaveAttribute("aria-busy", "true");
    } finally {
      await mock.eval("m => m.releaseReply('pattern_edit')");
    }
    await expect(rail.getByRole("button", { name: "New pattern", exact: true })).toBeVisible();
    await expect(rail.getByRole("button", { name: "Pattern 1", exact: true })).toHaveAttribute("aria-current", "true");
    await expect(rail).toHaveAttribute("aria-busy", "false");
    await expect(length).toHaveValue("32");
    expect(await mock.eval("m => m.state.project.pattern.notes")).toMatchObject([{ channel: 1, tick: 4800, key: 70 }]);
  });

  test("an ordinary rename reuses the accepted pattern list", async ({ app, mock }) => {
    const rail = app.getByRole("complementary", { name: "Patterns" });
    await expect(rail).toHaveAttribute("aria-busy", "false");
    const before = (await mock.calls("pattern_list")).length;
    await rail.getByRole("button", { name: "Rename" }).click();
    await rail.getByRole("textbox", { name: "Pattern name" }).fill("Bridge");
    await rail.getByRole("button", { name: "Save name" }).click();
    await expect(rail.getByRole("button", { name: "Bridge" })).toHaveAttribute("aria-current", "true");
    await expect(rail).toHaveAttribute("aria-busy", "false");
    // Wait for the independent Playlist refresh to observe the new pattern metadata.
    await expect.poll(async () => (await mock.calls("pattern_list")).length - before).toBe(1);
    await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect((await mock.calls("pattern_list")).length - before).toBe(1);
  });
});
