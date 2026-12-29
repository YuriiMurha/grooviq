import type { Page } from "@playwright/test";
import { clickCell, expect, pixelsAt, test } from "./fixture";
import { at, canvas, lane, local, nextFrame, sessionNotes, settled, tool, twoChannels, watchRollPress } from "./rollHelpers";

const notes = [
  { id: 1, channel: 1, tick: 480, length: 480, key: 60, velocity: 0.8 },
  { id: 2, channel: 1, tick: 1440, length: 480, key: 62, velocity: 0.8 },
];
test.use({ seed: { project: twoChannels(notes), audioLog: [] }, reducedMotion: "reduce" });

const gestures = ["move", "group", "length", "velocity", "marquee", "draw", "paint"] as const;
type Gesture = typeof gestures[number];

async function gesturePoints(page: Page, kind: Gesture) {
  if (kind === "velocity") {
    const rect = (await lane(page).boundingBox())!;
    const x = (await local(page, 480, 60)).x + 1;
    return {
      from: { x: rect.x + x, y: rect.y + 8 },
      to: { x: rect.x + x, y: rect.y + rect.height - 4 },
      read: () => pixelsAt(page, lane(page), [{ x, y: rect.height * 0.6 }]),
    };
  }
  // Start, end and one sample inside each changed part of the preview, in ticks and keys.
  const plan: Record<Exclude<Gesture, "velocity">, [number, number, number, number, [number, number][]]> = {
    move: [600, 60, 1080, 60, [[600, 60], [1080, 60]]],
    group: [600, 60, 1080, 60, [[1080, 60], [2040, 62]]],
    length: [950, 60, 1430, 60, [[1200, 60]]],
    marquee: [300, 64, 2100, 58, [[1100, 63]]],
    draw: [2280, 58, 2760, 58, [[2760, 58]]],
    paint: [2280, 58, 2760, 58, [[2280, 58], [2760, 58]]],
  };
  const [x0, y0, x1, y1, samples] = plan[kind];
  const points = await Promise.all(samples.map(([tick, key]) => local(page, tick, key)));
  return { from: await at(page, x0, y0), to: await at(page, x1, y1), read: () => pixelsAt(page, canvas(page), points) };
}

for (const kind of gestures) test(`Escape cancels a held ${kind} before release and keeps the previous Undo`, async ({ app, mock }) => {
  // Give Undo a real earlier edit on the other channel.
  await clickCell(app, 1, 12);
  await expect.poll(() => sessionNotes(mock)).toHaveLength(3);
  await app.getByRole("button", { name: /^Bass Init/ }).press("F7");
  await settled(app);
  const grid = app.getByRole("group", { name: "Piano roll note grid" });
  if (kind === "marquee") await tool(app, "Select").click();
  if (kind === "paint") await tool(app, "Paint").click();
  if (kind === "group") await app.keyboard.press("ControlOrMeta+a");
  await nextFrame(app);

  const { from, to, read } = await gesturePoints(app, kind);
  const before = await read();
  const original = await mock.eval("m => m.notes()");
  await app.mouse.move(from.x, from.y);
  await app.mouse.down();
  try {
    await app.mouse.move(to.x, to.y, { steps: 4 });
    await nextFrame(app);
    const held = await read();
    for (const [i, pixel] of before.entries()) expect(held[i], "a visible drag preview").not.toEqual(pixel);
    await app.keyboard.press("Escape");
    await nextFrame(app);
    await expect(grid).toBeVisible();
    expect(await read(), "Escape clears the preview before release").toEqual(before);
    await app.mouse.move(to.x + 35, to.y - 16, { steps: 3 });
    await nextFrame(app);
    expect(await read(), "movement after Escape cannot restart a drag").toEqual(before);
  } finally { await app.mouse.up(); }
  await nextFrame(app);
  await expect(grid).toBeVisible();
  expect(await mock.eval("m => m.notes()")).toEqual(original);
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  expect(await mock.calls("arrangement_history")).toHaveLength(0);
  if (kind === "draw") {
    await app.keyboard.press("Escape");
    await expect(grid).toHaveCount(0);
    await expect(app.getByRole("button", { name: /^Bass Init/ })).toBeFocused();
  }
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => sessionNotes(mock)).toEqual([[1, 480, 480, 60], [1, 1440, 480, 62]]);
  expect(await mock.calls("arrangement_history")).toHaveLength(1);
});

test("Escape removes only the held stamp after a note refresh", async ({ app, mock }) => {
  await app.keyboard.press("F7");
  await settled(app);
  const { from, to, read } = await gesturePoints(app, "draw");
  const before = await read();
  await app.mouse.move(from.x, from.y);
  await app.mouse.down();
  try {
    await app.mouse.move(to.x, to.y, { steps: 3 });
    const fetches = (await mock.calls("pattern_notes")).length;
    await mock.eval("m => m.addNote({ channel: 2, tick: 2400, length: 240, key: 70, velocity: 0.8 })");
    await expect.poll(async () => (await mock.calls("pattern_notes")).length).toBeGreaterThan(fetches);
    await nextFrame(app);
    expect(await read()).not.toEqual(before);
    await app.keyboard.press("Escape");
    await nextFrame(app);
    expect(await read()).toEqual(before);
  } finally { await app.mouse.up(); }
  await nextFrame(app);
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  await expect.poll(() => sessionNotes(mock)).toEqual([[1, 480, 480, 60], [1, 1440, 480, 62], [2, 2400, 240, 70]]);
});

for (const kind of ["draw", "move"] as const) test(`cancelling a ${kind} restores the selection from before the press`, async ({ app, mock }) => {
  await app.keyboard.press("F7");
  await settled(app);
  if (kind === "draw") await app.keyboard.press("ControlOrMeta+a");
  else {
    const second = await at(app, 1560, 62);
    await app.mouse.click(second.x, second.y);
  }
  const { from, to } = await gesturePoints(app, kind);
  await app.mouse.move(from.x, from.y);
  await app.mouse.down();
  try {
    await app.mouse.move(to.x, to.y, { steps: 3 });
    await app.keyboard.press("Escape");
  } finally { await app.mouse.up(); }
  await nextFrame(app);
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  // Delete acts on the old selection, never on a new stamp or the grabbed note.
  await app.keyboard.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual(kind === "draw" ? [] : [[1, 480, 480, 60]]);
});

test("Escape after a Shift-click with no drag clears the remaining selection", async ({ app, mock }) => {
  await app.keyboard.press("F7");
  await settled(app);
  await app.keyboard.press("ControlOrMeta+a");
  const first = await at(app, 600, 60);
  await app.mouse.move(first.x, first.y);
  await app.keyboard.down("Shift");
  await app.mouse.down();
  await app.keyboard.up("Shift");
  try { await app.keyboard.press("Escape"); }
  finally { await app.mouse.up(); }
  await expect(canvas(app)).toBeVisible();
  await app.keyboard.press("Delete");
  await nextFrame(app);
  expect(await mock.calls("notes_edit")).toHaveLength(0);
  expect(await sessionNotes(mock)).toHaveLength(2);
});

for (const kind of ["group", "velocity", "draw"] as const) test(`holding Escape after a ${kind} preserves the row and selection`, async ({ app, mock }) => {
  await app.keyboard.press("F7");
  await settled(app);
  const grid = app.getByRole("group", { name: "Piano roll note grid" });
  if (kind !== "draw") await app.keyboard.press("ControlOrMeta+a");
  const { from, to } = await gesturePoints(app, kind);
  await app.mouse.move(from.x, from.y);
  await app.mouse.down();
  await app.mouse.move(to.x, to.y, { steps: 3 });
  await app.keyboard.down("Escape");
  try {
    await app.keyboard.down("Escape");
    await app.mouse.move(to.x + 35, to.y - 16, { steps: 3 });
    await app.mouse.up();
    // Once the pointer is up the drag guard no longer protects the open row.
    await app.keyboard.down("Escape");
    await app.keyboard.down("Escape");
    await nextFrame(app);
    await expect(grid).toBeFocused();
    expect(await mock.calls("notes_edit")).toHaveLength(0);
  } finally { await app.keyboard.up("Escape"); }
  if (kind === "draw") {
    await app.keyboard.press("Escape");
    await expect(grid).toHaveCount(0);
  } else {
    await app.keyboard.press("Delete");
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
  }
});

for (const kind of ["move", "draw", "velocity"] as const) {
  for (const reason of ["capture loss", "window blur", "pending capture loss"] as const) {
    test(`${reason} cancels a held ${kind} and restores the original selection`, async ({ app, mock }) => {
      await app.keyboard.press("F7");
      await settled(app);
      const target = kind === "velocity" ? lane(app) : canvas(app);
      // Start with a different note selected for Draw and move. Velocity edits the selection itself.
      const selected = kind === "velocity" ? await at(app, 600, 60) : await at(app, 1560, 62);
      await app.mouse.click(selected.x, selected.y);
      await nextFrame(app);
      const { from, to, read } = await gesturePoints(app, kind);
      const before = await read();
      const original = await mock.eval("m => m.notes()");
      const pointer = await watchRollPress(target);
      await app.mouse.move(from.x, from.y);
      await app.mouse.down();
      try {
        if (reason !== "pending capture loss") {
          await app.mouse.move(to.x, to.y, { steps: 3 });
          await nextFrame(app);
          expect(await read(), "a drag preview is visible").not.toEqual(before);
        }
        if (reason === "window blur") await app.evaluate(() => window.dispatchEvent(new Event("blur")));
        else {
          await target.evaluate((el, id) => el.releasePointerCapture(id), await pointer());
          // Force delivery off the canvas, then bring the still-held pointer back.
          await app.mouse.move(8, 160);
        }
        await nextFrame(app);
        expect(await read(), "the preview disappears before release").toEqual(before);
        await app.mouse.move(to.x, to.y);
        await nextFrame(app);
        expect(await read(), "returning with the button down cannot restart the gesture").toEqual(before);
      } finally { await app.mouse.up(); }
      await nextFrame(app);
      await expect(canvas(app)).toBeVisible();
      expect(await mock.eval("m => m.notes()")).toEqual(original);
      expect(await mock.calls("notes_edit")).toHaveLength(0);
      expect(await mock.calls("arrangement_history")).toHaveLength(0);
      await app.keyboard.press("Delete");
      await expect.poll(() => sessionNotes(mock)).toEqual(kind === "velocity" ? [[1, 1440, 480, 62]] : [[1, 480, 480, 60]]);
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => sessionNotes(mock)).toHaveLength(2);
      const fresh = await at(app, 2520, 59);
      await app.mouse.click(fresh.x, fresh.y);
      await expect.poll(() => sessionNotes(mock)).toHaveLength(3);
      expect(await mock.calls("notes_edit")).toHaveLength(2);
    });
  }
}

for (const kind of ["draw", "velocity"] as const) {
  test(`releasing pending capture before a ${kind} click discards only that press`, async ({ app, mock }) => {
    await app.keyboard.press("F7");
    await settled(app);
    const target = kind === "velocity" ? lane(app) : canvas(app);
    const { from } = await gesturePoints(app, kind);
    const pointer = await watchRollPress(target);
    await app.mouse.move(from.x, from.y);
    await app.mouse.down();
    try {
      // No intervening move, so the browser may never send lostpointercapture.
      await target.evaluate((el, id) => el.releasePointerCapture(id), await pointer());
    } finally { await app.mouse.up(); }
    await nextFrame(app);
    expect(await mock.calls("notes_edit")).toHaveLength(0);
    await app.mouse.click(from.x, from.y);
    await expect.poll(() => mock.calls("notes_edit")).toHaveLength(1);
  });
}

for (const kind of ["move", "velocity"] as const) {
  test(`a captured ${kind} released outside the window commits exactly once`, async ({ app, mock }) => {
    await app.keyboard.press("F7");
    await settled(app);
    const { from } = await gesturePoints(app, kind);
    await app.mouse.move(from.x, from.y);
    await app.mouse.down();
    if (kind === "velocity") await app.mouse.move(from.x, -32, { steps: 4 });
    else await app.mouse.move(-32, from.y, { steps: 4 });
    await app.mouse.up();
    await expect.poll(() => mock.calls("notes_edit")).toHaveLength(1);
    await nextFrame(app);
    const state = () => mock.eval<number[][]>("m => m.notes().map(n => [n.key, n.tick, n.velocity]).sort((a,b) => a[0]-b[0])");
    expect(await state()).toEqual([[60, kind === "move" ? 0 : 480, kind === "velocity" ? 1 : Math.fround(0.8)], [62, 1440, 0.8]]);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(state).toEqual([[60, 480, 0.8], [62, 1440, 0.8]]);
    expect(await mock.calls("notes_edit")).toHaveLength(1);
  });
}
