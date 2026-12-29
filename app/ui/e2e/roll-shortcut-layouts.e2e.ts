import type { Page } from "@playwright/test";
import { expect, test } from "./fixture";
import { patternChip } from "./patternHelpers";
import { at, boxSelect, drag, openRoll, sessionNotes, settled, tool, twoChannels } from "./rollHelpers";

// Synthetic events verify delivered-event routing, not OS layout delivery.
async function delivered(page: Page, key: string, code: string, mod = true, altKey = false) {
  return page.evaluate(({ key, code, mod, altKey }) => {
    const mac = /^mac/i.test(navigator.platform);
    const e = new KeyboardEvent("keydown", { key, code, altKey, metaKey: mod && mac, ctrlKey: mod && !mac, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  }, { key, code, mod, altKey });
}

test.use({ seed: { project: twoChannels([
  { id: 1, channel: 1, tick: 100, length: 200, key: 60, velocity: 0.8 },
  { id: 2, channel: 1, tick: 1130, length: 240, key: 62, velocity: 0.8 },
  { id: 3, channel: 2, tick: 100, length: 240, key: 70, velocity: 0.8 },
]) } });

for (const fallback of [false, true]) {
  test(`${fallback ? "non-ASCII fallback" : "printed letters"} edit actual notes`, async ({ app, mock }) => {
    await openRoll(app);
    // Printed Q at physical A must leave the empty selection alone.
    expect(await delivered(app, "q", "KeyA")).toBe(false);
    await app.keyboard.press("Delete");
    expect(await sessionNotes(mock)).toHaveLength(3);
    expect(await delivered(app, fallback ? "я" : "a", fallback ? "KeyA" : "KeyQ")).toBe(true);
    // Selection is demonstrated by the physical Option+Q transform's note data.
    expect(await delivered(app, "œ", "KeyQ", false, true)).toBe(true);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 200, 60], [1, 1200, 240, 62], [2, 100, 240, 70]]);
    expect(await delivered(app, fallback ? "Dead" : "c", fallback ? "KeyC" : "KeyI")).toBe(true);
    const p = await at(app, 3000, 66);
    await app.mouse.move(p.x, p.y);
    expect(await delivered(app, fallback ? "." : "v", fallback ? "KeyV" : "Period")).toBe(true);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 200, 60], [1, 2880, 200, 60], [1, 1200, 240, 62], [1, 4080, 240, 62], [2, 100, 240, 70]]);
    // The pasted selection crosses a bar line, so duplication advances by two bars.
    expect(await delivered(app, fallback ? "Unidentified" : "b", fallback ? "KeyB" : "KeyX")).toBe(true);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 200, 60], [1, 2880, 200, 60], [1, 10560, 200, 60], [1, 1200, 240, 62], [1, 4080, 240, 62], [1, 11760, 240, 62], [2, 100, 240, 70]]);
    await app.keyboard.press("Backspace");
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(5);
  });
}

test("the Playlist loop ruler keeps edit keys away from the selected note without a selected clip", async ({ app, mock }) => {
  await app.setViewportSize({ width: 1440, height: 1000 });
  await app.keyboard.press("F7");
  await app.keyboard.press("F5");
  const ruler = app.getByRole("group", { name: "Playlist loop ruler" });
  await expect(ruler).toBeVisible();
  await settled(app);
  const before = await sessionNotes(mock);
  await boxSelect(app, 0, 61, 460, 59);
  const select = tool(app, "Select");
  await select.focus();
  await app.keyboard.press("ControlOrMeta+KeyC");
  await ruler.focus();
  for (const key of ["Delete", "ControlOrMeta+KeyA", "ControlOrMeta+KeyV", "Backspace"]) {
    await app.keyboard.press(key);
    await expect(ruler).toBeFocused();
  }
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  expect(await sessionNotes(mock)).toEqual(before);

  // The original selection and clipboard must both still work back in Notes.
  await select.focus();
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual(before.slice(1));
  await app.keyboard.press("ControlOrMeta+KeyV");
  await expect.poll(async () => (await sessionNotes(mock)).length).toBe(before.length);
});

async function selectWithPlaylist(app: Page) {
  await app.setViewportSize({ width: 1440, height: 1000 });
  await app.keyboard.press("F7");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  await expect(playlist).toHaveAttribute("aria-busy", "false");
  await settled(app);
  await boxSelect(app, 0, 61, 460, 59);
  await app.keyboard.press("ControlOrMeta+KeyC");
  return playlist;
}

test("clicking a Playlist tool or an empty spot protects notes even if the click leaves focus behind", async ({ app, mock }) => {
  const playlist = await selectWithPlaylist(app);
  const before = await sessionNotes(mock);
  const select = tool(app, "Select");
  const empty = playlist.getByRole("heading");
  for (const target of [playlist.getByRole("button", { name: "Select", exact: true }), empty]) {
    await target.click();
    if (target === empty) await app.getByRole("button", { name: "Stop", exact: true }).click();
    for (const key of ["Delete", "ControlOrMeta+KeyA", "ControlOrMeta+KeyV"]) await app.keyboard.press(key);
    await settled(app);
    expect(await mock.calls("notes_edit")).toHaveLength(0);
    expect(await sessionNotes(mock)).toEqual(before);
    await select.click();
  }
  await app.getByRole("button", { name: "Stop", exact: true }).click();
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual(before.slice(1));
  await app.keyboard.press("ControlOrMeta+KeyV");
  await expect.poll(async () => (await sessionNotes(mock)).length).toBe(before.length);
});

for (const target of ["note tool", "note grid", "instrument strip", "resize grip", "maximize button"]) test(`returning to the ${target} leaves the focused Playlist clip intact`, async ({ app, mock }) => {
  const playlist = await selectWithPlaylist(app);
  const before = await sessionNotes(mock);
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await canvas.click({ position: { x: 48, y: 32 } });
  await expect(playlist.getByRole("button", { name: /^Duplicate clip/ })).toBeEnabled();
  await expect(canvas).toBeFocused();
  const edits = await mock.calls("arrangement_edit");
  if (target === "note tool") await tool(app, "Select").click();
  else if (target === "instrument strip") await app.getByRole("group", { name: "Bass controls" }).getByText("Bass", { exact: true }).click();
  else if (target === "resize grip") await app.getByRole("separator", { name: "Notes height" }).focus();
  else if (target === "maximize button") await app.getByRole("button", { name: "Maximize notes" }).focus();
  else await drag(app, await at(app, 0, 61), await at(app, 460, 59));
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual(before.slice(1));
  expect(await mock.calls("arrangement_edit")).toEqual(edits);
});

test("the rack leaves tool letters available without giving edit keys back to Notes", async ({ app, mock }) => {
  const typing = app.getByRole("button", { name: "Typing keyboard", exact: true });
  if ((await typing.getAttribute("aria-pressed")) === "true") await typing.click();
  await app.keyboard.press("F7");
  await settled(app);
  await app.getByRole("region", { name: "Channel rack" }).getByRole("button", { name: /^Bass / }).click();
  await app.keyboard.press("e");
  await expect(tool(app, "Select")).toHaveAttribute("aria-pressed", "true");
  await app.keyboard.press("ControlOrMeta+KeyA");
  await app.keyboard.press("Delete");
  expect(await sessionNotes(mock)).toHaveLength(3);
});

test("Delete on the pattern chip leaves the selected notes intact", async ({ app, mock }) => {
  await openRoll(app);
  await app.keyboard.press("ControlOrMeta+KeyA");
  const before = await sessionNotes(mock);
  await patternChip(app).press("Delete");
  await expect(patternChip(app)).toBeFocused();
  expect(await sessionNotes(mock)).toEqual(before);
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  await tool(app, "Select").focus();
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual([[2, 100, 240, 70]]);
});

test("editing exclusions leave note selection unchanged", async ({ app, mock }) => {
  await openRoll(app);
  for (const kind of ["input", "editable", "dialog", "rack"]) {
    const prevented = await app.evaluate((kind) => {
      const container = document.createElement("div");
      if (kind === "dialog") { container.setAttribute("role", "dialog"); container.setAttribute("aria-modal", "true"); }
      if (kind === "rack") container.className = "panel panel-rack";
      const target = document.createElement(kind === "input" ? "input" : "div");
      if (kind === "editable") target.contentEditable = "true";
      container.append(target);
      document.body.append(container);
      if (kind === "rack") target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const mac = /^mac/i.test(navigator.platform);
      const event = new KeyboardEvent("keydown", { key: "a", code: "KeyQ", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      container.remove();
      return event.defaultPrevented;
    }, kind);
    expect(prevented).toBe(false);
    await app.keyboard.press("Delete");
    expect(await sessionNotes(mock)).toHaveLength(3);
  }
  await tool(app, "Select").click();
  await delivered(app, "a", "KeyQ");
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual([[2, 100, 240, 70]]);
});
