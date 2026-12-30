import { themes, THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { expect, test, pixelsAt, colourDistance } from "./fixture";
import { openRoll, sessionNotes, twoChannels, boxSelect, local, nextFrame, canvas } from "./rollHelpers";
import { humanize } from "../src/roll/transforms";
const notes = [60, 64, 67].map((key, i) => ({ id: i + 1, channel: 1, tick: 480, key, length: 240, velocity: Math.fround(0.8), slide: false }));
// At this width Feel is a direct toolbar control, with its own popover.
test.use({ viewport: { width: 1920, height: 1080 }, seed: { project: twoChannels(notes, { key: { root: 0, scale: "major" } }) } });
test("feel controls apply actual selected notes with whole-operation history", async ({ app, mock }, info) => {
  await openRoll(app);
  await boxSelect(app, 10, 70, 1500, 58);
  const before = await sessionNotes(mock);
  await nextFrame(app);
  const point = await local(app, 510, 67);
  const [beforePixel] = await pixelsAt(app, canvas(app), [point]);
  await app.getByLabel("Feel", { exact: true }).click();
  const spread = app.getByRole("slider", { name: "Strum spread", exact: true });
  await spread.press("End");
  await app.getByRole("button", { name: "Strum up", exact: true }).click();
  await expect.poll(() => sessionNotes(mock)).toEqual([[1,480,240,60],[1,600,240,64],[1,720,240,67]]);
  await nextFrame(app);
  const [afterPixel] = await pixelsAt(app, canvas(app), [point]);
  expect(colourDistance(beforePixel, afterPixel)).toBeGreaterThan(50);
  await app.keyboard.press("ControlOrMeta+KeyZ");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);
  await app.keyboard.press("ControlOrMeta+Shift+KeyZ");
  await expect.poll(() => sessionNotes(mock)).toEqual([[1,480,240,60],[1,600,240,64],[1,720,240,67]]);
  await app.keyboard.press("ControlOrMeta+KeyZ");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);
  await app.getByLabel("Feel", { exact: true }).click();
  await spread.dblclick();
  await expect(spread).toHaveAttribute("aria-valuenow", "30");
  const timing = app.getByRole("slider", { name: "Humanize timing", exact: true });
  const velocity = app.getByRole("slider", { name: "Humanize velocity", exact: true });
  await timing.press("End"); await velocity.press("Home");
  await app.getByRole("button", { name: "Humanize", exact: true }).click();
  const expected = humanize(notes, 120, 0, 1);
  await expect.poll(() => sessionNotes(mock)).toEqual(expected.map(n => [n.channel,n.tick,n.length,n.key]));
  const edited = (await mock.calls("notes_edit")).at(-1)!.args.edit as { update: typeof notes };
  expect(edited.update.map(n => n.velocity)).toEqual([Math.fround(0.8),Math.fround(0.8),Math.fround(0.8)]);
  await app.keyboard.press("ControlOrMeta+KeyZ");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);
  await app.getByLabel("Feel", { exact: true }).click();
  await timing.press("Home"); await velocity.press("End");
  await app.getByRole("button", { name: "Humanize", exact: true }).click();
  const actual = (await mock.calls("notes_edit")).at(-1)!.args.edit as { update: typeof notes };
  expect(actual.update).toEqual(humanize(notes, 0, 1, 2));
  await app.screenshot({ path: info.outputPath("feel.png") });
});
test("cancel and reset reuse knob ownership; key cues retain preview release", async ({ app, mock }) => {
  await openRoll(app);
  await app.getByLabel("Feel", { exact: true }).click();
  const knob = app.getByRole("slider", { name: "Humanize timing", exact: true });
  const b = (await knob.boundingBox())!;
  await app.mouse.move(b.x + b.width/2, b.y + 20); await app.mouse.down();
  await app.mouse.move(b.x + b.width/2, b.y - 40, { steps: 4 });
  await app.keyboard.press("Escape"); await app.mouse.up();
  await expect(app.getByRole("group", { name: "Transform amounts" })).not.toBeVisible();
  await app.getByLabel("Feel", { exact: true }).click();
  await expect(knob).toHaveAttribute("aria-valuenow", "20");
  await knob.press("End"); await knob.dblclick();
  await expect(knob).toHaveAttribute("aria-valuenow", "20");
  const root = app.locator('.roll-key[data-key="60"]');
  const other = app.locator('.roll-key[data-key="61"]');
  expect(await root.evaluate(el => getComputedStyle(el).boxShadow)).not.toEqual(await other.evaluate(el => getComputedStyle(el).boxShadow));
  const keys = app.getByRole("group", { name: "Piano keys" });
  const p = await local(app, 0, 60); const kb = (await keys.boundingBox())!;
  await app.mouse.move(kb.x+15, kb.y+p.y); await app.mouse.down();
  await app.mouse.up();
  await expect.poll(async () => (await mock.calls("channel_note")).filter(c => c.args.on === false).length).toBe(1);
  await expect(app.locator(".roll-key.held")).toHaveCount(0);
});

test("tick knob reaches its range with one ordinary drag and keeps integer fine keys", async ({ app }) => {
  await openRoll(app);
  await app.getByLabel("Feel", { exact: true }).click();
  const knob = app.getByRole("slider", { name: "Strum spread", exact: true });
  const b = (await knob.boundingBox())!;
  await app.mouse.move(b.x+b.width/2,b.y+b.height/2); await app.mouse.down();
  await app.mouse.move(b.x+b.width/2,b.y+b.height/2-180,{steps:12}); await app.mouse.up();
  await expect(knob).toHaveAttribute("aria-valuenow","120");
  await knob.dblclick(); await expect(knob).toHaveAttribute("aria-valuenow","30");
  await knob.press("Shift+ArrowUp"); await expect(knob).toHaveAttribute("aria-valuenow","31");
});
test("Feel dismisses with Escape and outside clicks without taking outside focus", async ({ app }) => {
  await openRoll(app);
  const trigger=app.getByLabel("Feel", { exact: true }); const panel=app.getByRole("group",{name:"Transform amounts"});
  await trigger.click(); await app.getByRole("slider",{name:"Strum spread",exact:true}).focus();
  await app.keyboard.press("Escape"); await expect(panel).not.toBeVisible(); await expect(trigger).toBeFocused();
  await trigger.click(); const outside=app.getByRole("textbox",{name:"BPM",exact:true});
  await outside.click(); await expect(panel).not.toBeVisible(); await expect(outside).toBeFocused();
});

test("Feel lets a held note go and keeps playback and the typing keyboard available", async ({ app, mock }) => {
  await openRoll(app);
  await boxSelect(app, 10, 70, 1500, 58);
  const before = await sessionNotes(mock);
  const calls = (await mock.calls("channel_note")).length;
  await app.keyboard.down("z");
  await expect.poll(async () => (await mock.calls("channel_note")).length).toBe(calls + 1);
  const feel = app.getByLabel("Feel", { exact: true });
  await feel.press("Enter");
  const panel = app.getByRole("group", { name: "Transform amounts" });
  await expect(panel).toBeVisible();
  await app.keyboard.up("z");
  await expect.poll(async () => (await mock.calls("channel_note")).at(-1)?.args.on).toBe(false);
  const knob = panel.getByRole("slider", { name: "Strum spread" });
  await expect(knob).toBeFocused();
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);
  await app.keyboard.down("x");
  await expect.poll(async () => (await mock.calls("channel_note")).length).toBe(calls + 3);
  await app.keyboard.up("x");
  await expect.poll(async () => (await mock.calls("channel_note")).slice(calls).map(c => c.args.on))
    .toEqual([true, false, true, false]);
  await expect(knob).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(feel).toBeFocused();
  expect(await sessionNotes(mock)).toEqual(before);
  expect((await mock.view()).canUndo).toBe(false);
});

test("Shift+Tab from the first knob returns to Feel without closing it", async ({ app }) => {
  await openRoll(app);
  const feel = app.getByLabel("Feel", { exact: true });
  await feel.press("Enter");
  await expect(app.getByRole("slider", { name: "Strum spread" })).toBeFocused();
  await app.keyboard.press("Shift+Tab");
  await expect(feel).toBeFocused();
  await nextFrame(app);
  await expect(app.getByRole("group", { name: "Transform amounts" })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(app.getByRole("group", { name: "Transform amounts" })).toBeHidden();
});

for (const { id } of themes) {
  test(`Feel keeps its controls reachable after toolbar overflow in ${id}`, async ({ app }, info) => {
    await app.evaluate(({ key, id }) => localStorage.setItem(key, id), { key: THEME_PREFERENCE_KEY, id });
    await app.reload();
    await openRoll(app);
    await app.getByLabel("Feel", { exact: true }).click();
    const panel = app.getByRole("group", { name: "Transform amounts" });
    await expect(panel).toBeVisible();
    for (const width of id === "riso" ? [1280, 450] : [1280]) {
      await app.setViewportSize({ width, height: width === 450 ? 280 : 800 });
      await nextFrame(app);
      await expect.poll(() => panel.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 8 && rect.right <= innerWidth - 8 && rect.top >= 8 && rect.bottom <= innerHeight - 8;
      })).toBe(true);
      for (const knob of await panel.getByRole("slider").all()) await knob.click({ trial: true });
      await info.attach(`feel-${id}-${width}.png`, { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
    }
    await app.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  });
}
