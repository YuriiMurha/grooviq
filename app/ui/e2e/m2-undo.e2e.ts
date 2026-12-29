// M2 Task 15: undo and redo of note changes (Mod+Z, Mod+Shift+Z). Assertions read the mock
// session's command log and notes, and what the piano roll draws.
import type { Page } from "@playwright/test";
import { clickCell, colourDistance, expect, pixelsAt, test, type Mock } from "./fixture";
import { at, canvas, local, nextFrame, openRoll, sessionNotes, shot, twoChannels } from "./rollHelpers";

const UNDO = "ControlOrMeta+z";
const REDO = "ControlOrMeta+Shift+z";

const cmds = async (mock: Mock) => (await mock.calls()).map((c) => c.cmd);
const count = async (mock: Mock, cmd: string) => (await mock.calls(cmd)).length;
const historyCount = async (mock: Mock, undo: boolean) =>
  (await mock.calls("arrangement_history")).filter((call) => call.args.undo === undo).length;
const hold = (mock: Mock, cmd: string) => mock.eval(`(m) => m.holdCommand("${cmd}")`);
const release = (mock: Mock, cmd: string) => mock.eval(`(m) => m.releaseCommand("${cmd}")`);

/** What the roll shows at (tick, key). */
const pixel = async (page: Page, tick: number, key: number) => {
  await nextFrame(page);
  return (await pixelsAt(page, canvas(page), [await local(page, tick, key)]))[0];
};

test.describe("undo and redo", () => {
  // Bass (row 0) and Lead (row 1), two synth channels with no notes yet.
  test.use({ seed: { project: twoChannels([]) } });

  test("opening the roll during a sent Undo removes the note from the newly opened view", async ({ app, mock }) => {
    await clickCell(app, 0, 4);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 960, 240, 60]]);
    await hold(mock, "arrangement_history");
    try {
      await app.keyboard.press(UNDO);
      await expect.poll(() => historyCount(mock, true)).toBe(1);
      await openRoll(app);
      const drawn = await pixel(app, 1080, 60);
      await release(mock, "arrangement_history");
      await expect.poll(() => sessionNotes(mock)).toEqual([]);
      await expect.poll(async () => colourDistance(await pixel(app, 1080, 60), drawn)).toBeGreaterThan(40);
      await expect(app.locator(".undo-button")).toBeDisabled();
      await app.keyboard.press(REDO);
      await expect.poll(async () => colourDistance(await pixel(app, 1080, 60), drawn)).toBeLessThan(8);
      expect(await historyCount(mock, true)).toBe(1);
      expect(await historyCount(mock, false)).toBe(1);
    } finally { await release(mock, "arrangement_history"); }
  });

  test("undo_and_redo_in_the_roll_and_the_grid", async ({ app, mock }, info) => {
    // The step grid: two steps, each one change.
    await clickCell(app, 0, 0);
    await clickCell(app, 0, 4);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60], [1, 960, 240, 60]]);
    await expect.poll(() => mock.view().then((v) => [v.canUndo, v.canRedo])).toEqual([true, false]);
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60]]);
    await expect.poll(() => mock.view().then((v) => [v.canUndo, v.canRedo, v.dirty])).toEqual([true, true, true]);
    await expect.poll(() => mock.view().then((v) => v.pattern.cells["1"][4])).toBeNull();
    await app.keyboard.press(REDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60], [1, 960, 240, 60]]);

    // An undo pressed while a step edit is still on its way waits for it.
    const gridUndos = await historyCount(mock, true);
    await hold(mock, "project_edit");
    await clickCell(app, 0, 8);
    await app.keyboard.press(UNDO);
    await nextFrame(app);
    expect(await historyCount(mock, true)).toBe(gridUndos);
    await release(mock, "project_edit");
    await expect.poll(() => historyCount(mock, true)).toBe(gridUndos + 1);
    const order = (await cmds(mock)).filter((c) => c === "project_edit" || c === "arrangement_history");
    expect(order.slice(-2)).toEqual(["project_edit", "arrangement_history"]);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60], [1, 960, 240, 60]]);

    // The piano roll: a drawn note goes and comes back, and the roll shows it each time.
    await openRoll(app);
    const empty = await pixel(app, 2_000, 64);
    await app.mouse.click(...xy(await at(app, 2_000, 64)));
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(3);
    const drawn = await pixel(app, 2_000, 64);
    expect(colourDistance(drawn, empty)).toBeGreaterThan(40);
    const fetches = await count(mock, "pattern_notes");
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(2);
    // The roll fetched the notes again and no longer draws the note.
    await expect.poll(() => count(mock, "pattern_notes")).toBeGreaterThan(fetches);
    await expect.poll(async () => colourDistance(await pixel(app, 2_000, 64), empty)).toBeLessThan(8);
    await shot(app, info, "undone");
    await app.keyboard.press(REDO);
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(3);
    await expect.poll(async () => colourDistance(await pixel(app, 2_000, 64), drawn)).toBeLessThan(8);

    // An undo pressed while the roll's edit is in flight waits for it too.
    await hold(mock, "notes_edit");
    await app.mouse.click(...xy(await at(app, 3_000, 67)));
    await app.keyboard.press(UNDO);
    await nextFrame(app);
    const undos = await historyCount(mock, true);
    expect(undos).toBe(gridUndos + 2);
    await release(mock, "notes_edit");
    await expect.poll(() => historyCount(mock, true)).toBe(undos + 1);
    // The new note was made, then undone: the three notes from before stay.
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(3);
    const order2 = (await cmds(mock)).filter((c) => c === "notes_edit" || c === "arrangement_history");
    expect(order2.slice(-2)).toEqual(["notes_edit", "arrangement_history"]);

    // During a drag, undo is ignored.
    const before = await historyCount(mock, true);
    const from = await at(app, 1_960, 64);
    await app.mouse.move(from.x, from.y);
    await app.mouse.down();
    await app.mouse.move(from.x + 20, from.y - 10, { steps: 3 });
    await app.keyboard.press(UNDO);
    await app.mouse.up();
    await nextFrame(app);
    expect(await historyCount(mock, true)).toBe(before);
  });

  test("a_recorded_take_undoes_in_one_step", async ({ app, mock }) => {
    // Two notes played on the typing keyboard in one take, each committed on its own.
    await app.getByRole("button", { name: "Record" }).click();
    await app.getByRole("button", { name: "Play", exact: true }).click();
    for (const [key, at] of [["z", 0], ["x", 960]] as const) {
      await mock.eval(`(m) => m.hold(${at})`);
      await app.keyboard.down(key);
      await mock.eval(`(m) => m.hold(${at + 480})`);
      await app.keyboard.up(key);
    }
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 480, 48], [1, 960, 480, 50]]);
    await app.getByRole("button", { name: "Stop", exact: true }).click();
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
    await expect.poll(() => mock.view().then((v) => v.canUndo)).toBe(false);
    await app.keyboard.press(REDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 480, 48], [1, 960, 480, 50]]);
    // A second take is a step of its own.
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await mock.eval("(m) => m.hold(1920)");
    await app.keyboard.down("c");
    await mock.eval("(m) => m.hold(2400)");
    await app.keyboard.up("c");
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(3);
    await app.getByRole("button", { name: "Stop", exact: true }).click();
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 480, 48], [1, 960, 480, 50]]);
  });

  test("two_takes_without_an_undo_between_are_two_steps", async ({ app, mock }) => {
    await app.getByRole("button", { name: "Record" }).click();
    for (const [key, at] of [["z", 0], ["x", 960]] as const) {
      // Each take: Play, one note, Stop.
      await app.getByRole("button", { name: "Play", exact: true }).click();
      await mock.eval(`(m) => m.hold(${at})`);
      await app.keyboard.down(key);
      await mock.eval(`(m) => m.hold(${at + 480})`);
      await app.keyboard.up(key);
      await app.getByRole("button", { name: "Stop", exact: true }).click();
    }
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 480, 48], [1, 960, 480, 50]]);
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 480, 48]]);
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
  });

  test("undo_is_ignored_while_typing_in_the_bpm_field", async ({ app, mock }) => {
    await clickCell(app, 0, 0);
    await expect.poll(() => sessionNotes(mock).then((n) => n.length)).toBe(1);
    const bpm = app.getByRole("textbox", { name: "BPM" });
    await bpm.click();
    await bpm.fill("128");
    await app.keyboard.press(UNDO);
    await app.keyboard.press(REDO);
    await nextFrame(app);
    // The field kept the key for its own text; no note change was undone.
    expect(await historyCount(mock, true)).toBe(0);
    expect(await historyCount(mock, false)).toBe(0);
    expect(await sessionNotes(mock)).toEqual([[1, 0, 240, 60]]);
    await bpm.press("Escape");
    // Outside the field the same keys undo.
    await app.locator("body").click({ position: { x: 5, y: 5 } });
    await app.keyboard.press(UNDO);
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
  });
});

const xy = (p: { x: number; y: number }): [number, number] => [p.x, p.y];

test.describe("the live fixture's history", () => {
  // Correctness under scheduler contention; performance acceptance lives in the bench.
  test.describe.configure({ timeout: 120_000 });
  test.use({ seed: { project: twoChannels([]) } });

  test("keeps_the_shells_note_budget", async ({ app, mock }, info) => {
    // undo.rs: MAX_UNDO_NOTES = 2,000,000 changed notes (before and after) over every step.
    // Eleven edits that each change all 100,000 notes hold 200,000 apiece: the oldest one goes.
    const steps = await app.evaluate(async () => {
      const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: object) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      const m = (window as unknown as { __grooviqMock: { state: { project: { pattern: { notes: object[] } } } } }).__grooviqMock;
      const timings: { stage: string; ms: number }[] = [];
      let last = performance.now();
      const stamp = (stage: string) => {
        const now = performance.now();
        timings.push({ stage, ms: now - last });
        last = now;
      };
      stamp("seed-start");
      const count = 100_000;
      m.state.project.pattern.notes = Array.from({ length: count }, (_, i) => ({
        id: i + 1, channel: 1, tick: i, length: 10, key: 40, velocity: 0.5, slide: false,
      }));
      stamp("seed-end");
      const { generation } = (await ipc.invoke("project_view")) as { generation: number };
      const history = async (undo: boolean) => {
        const { generation, revision } = await ipc.invoke("arrangement_view", { offset: 0, limit: 1 }) as { generation: number; revision: number };
        const reply = await ipc.invoke("arrangement_history", { generation, revision, undo }) as { status: string; effect: { kind: string } };
        if (reply.status !== "applied") throw new Error("History refused");
        return reply.effect.kind !== "empty";
      };
      for (let edit = 0; edit < 11; edit++) {
        const view = (await ipc.invoke("project_view")) as { notesRevision: number };
        const update = Array.from({ length: count }, (_, i) => ({
          id: i + 1, channel: 1, tick: i, length: 10, key: 41 + edit, velocity: 0.5, slide: false,
        }));
        await ipc.invoke("notes_edit", { edit: { generation, patternId: 0, baseRevision: view.notesRevision, add: [], update, delete: [] } });
      }
      stamp("edits-end");
      let undone = 0;
      while (undone < 12 && await history(true)) undone++;
      stamp("undo-end");
      const first = [...new Set(m.state.project.pattern.notes.map((n) => (n as { key: number }).key))];
      // Five redone, then a new edit: the five undone ones are forgotten, and with them their
      // notes, so six steps fit.
      for (let i = 0; i < 5; i++) await history(false);
      stamp("redo-end");
      const view = (await ipc.invoke("project_view")) as { notesRevision: number };
      const update = Array.from({ length: count }, (_, i) => ({
        id: i + 1, channel: 1, tick: i, length: 10, key: 90, velocity: 0.5, slide: false,
      }));
      await ipc.invoke("notes_edit", { edit: { generation, patternId: 0, baseRevision: view.notesRevision, add: [], update, delete: [] } });
      let again = 0;
      while (again < 12 && await history(true)) again++;
      stamp("branch-undo-end");
      // Check every field of every retained note, not only the set of pitches.
      const exact = m.state.project.pattern.notes.length === count && m.state.project.pattern.notes.every((raw, i) => {
        const n = raw as { id: number; channel: number; tick: number; length: number; key: number; velocity: number; slide: boolean };
        return n.id === i + 1 && n.channel === 1 && n.tick === Math.min(i, 256 * 240 - 1) && n.length === 10 && n.key === 41 && n.velocity === 0.5 && n.slide === false;
      });
      return { undone, first, again, exact, timings };
    });
    // Ten steps back is the first edit's notes.
    await info.attach("budget-stages", { body: JSON.stringify(steps.timings), contentType: "application/json" });
    expect({ ...steps, timings: undefined }).toEqual({ undone: 10, first: [41], again: 6, exact: true, timings: undefined });
    expect(await mock.view().then((v) => [v.canUndo, v.canRedo])).toEqual([false, true]);
  });
});

test.describe("the live fixture's pattern length", () => {
  test.use({ seed: { project: twoChannels([]) } });

  test("manual length and note growth share chronological undo", async ({ app }) => {
    const lengths = await app.evaluate(async () => {
      const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: object) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      const view = async () =>
        (await ipc.invoke("project_view")) as { notesRevision: number; generation: number; pattern: { steps: number } };
      const { generation } = await view();
      const stamp = async () => {
        const current = await ipc.invoke("project_view") as { generation: number; notesRevision: number; pattern: { id: number } };
        return { generation: current.generation, patternId: current.pattern.id, revision: current.notesRevision };
      };
      const history = async (undo: boolean) => {
        const { generation, revision } = await ipc.invoke("arrangement_view", { offset: 0, limit: 1 }) as { generation: number; revision: number };
        const reply = await ipc.invoke("arrangement_history", { generation, revision, undo }) as { status: string; effect: { kind: string } };
        if (reply.status !== "applied") throw new Error("History refused");
        return reply.effect.kind !== "empty";
      };
      const add = async (tick: number) => {
        const v = await view();
        const note = { channel: 1, tick, length: 240, key: 60, velocity: 0.8, slide: false };
        await ipc.invoke("notes_edit", { edit: { generation, patternId: 0, baseRevision: v.notesRevision, add: [note], update: [], delete: [] } });
        return (await view()).pattern.steps;
      };
      const out: number[] = [];
      out.push(await add(5_000)); // grows 16 -> 32
      out.push(await add(10_000)); // grows 32 -> 48
      await ipc.invoke("project_edit", { edit: { kind: "setPatternLength", steps: 40 }, generation, stamp: await stamp() });
      out.push(await add(12_000)); // past 40 steps: grows to 64
      for (let i = 0; i < 4; i++) {
        await history(true);
        out.push((await view()).pattern.steps);
      }
      for (let i = 0; i < 4; i++) {
        await history(false);
        out.push((await view()).pattern.steps);
      }
      return out;
    });
    expect(lengths).toEqual([32, 48, 64, 40, 48, 32, 16, 32, 48, 40, 64]);
  });
});

test.describe("the live fixture's pattern history", () => {
  test.use({ seed: { project: twoChannels([]) } });

  /** Runs `body` in the page with the mock's IPC and state (as `ipc`, `m` and `steps()`). */
  const inPage = <T,>(page: Page, body: string) =>
    page.evaluate(`(async () => {
      const ipc = window.__TAURI_INTERNALS__;
      const m = window.__grooviqMock;
      const steps = () => m.view().pattern.steps;
      const generation = m.view().generation;
      const stamp = () => { const current=m.view(); return { generation:current.generation, patternId:current.pattern.id, revision:current.notesRevision }; };
      const edit = (edit) => ipc.invoke("project_edit", { edit, generation, stamp:stamp() });
      const history = async (undo) => {
        const { generation, revision } = await ipc.invoke("arrangement_view", { offset: 0, limit: 1 });
        const reply = await ipc.invoke("arrangement_history", { generation, revision, undo });
        if (reply.status !== "applied" || reply.effect.kind === "empty") throw new Error("Expected a history step");
      };
      const add = async (tick) => {
        const v = await ipc.invoke("project_view");
        const note = { channel: 1, tick, length: 240, key: 60, velocity: 0.8, slide: false };
        return ipc.invoke("notes_edit", { edit: { generation, patternId: 0, baseRevision: v.notesRevision, add: [note], update: [], delete: [] } });
      };
      ${body}
    })()`) as Promise<T>;

  test("manual lengths share the 200 step budget", async ({ mockPage }) => {
    const out = await inPage<{ retained: number; steps: number; undone: number }>(mockPage, `
      await add(5000);
      for (let i = 0; i < 1000; i++) await edit({ kind: "setPatternLength", steps: 1 + (i % 200) });
      const last = steps();
      await history(true);
      return { retained: m.state.history.undo.length + m.state.history.redo.length, steps: last, undone: steps() };
    `);
    expect(out.retained).toBe(200);
    expect(out.undone).toBe(out.steps - 1);
  });

  test("forgets_the_growth_of_cleared_redo", async ({ mockPage }) => {
    const out = await inPage<{ retained: number; steps: number }>(mockPage, `
      for (let i = 0; i < 1000; i++) {
        await add(5000 + (i % 100));
        await edit({ kind: "setPatternLength", steps: 16 });
        await history(true);
        await history(true);
      }
      return { retained: m.state.history.undo.length + m.state.history.redo.length, steps: steps() };
    `);
    expect(out.retained).toBe(2);
    expect(out.steps).toBe(16);
  });

  test("undoes_an_identical_update_that_grew_the_pattern", async ({ app }) => {
    const out = await inPage<number[]>(app, `
      await add(5000);
      await edit({ kind: "setPatternLength", steps: 16 });
      const v = await ipc.invoke("project_view");
      const note = m.notes()[0];
      await ipc.invoke("notes_edit", { edit: { generation, patternId: 0, baseRevision: v.notesRevision, add: [], update: [note], delete: [] } });
      const out = [steps()];
      await history(true); out.push(steps(), m.notes().length);
      await history(false); out.push(steps());
      return out;
    `);
    // Grown to 32; the undo takes only the growth back (the note stays); redo grows again.
    expect(out).toEqual([32, 16, 1, 32]);
  });

  test("keeps_the_bar_of_each_growth", async ({ app }) => {
    // The reviewer's case: growth rounded in 3/4, then a note in 5/8, then undo and redo.
    const out = await inPage<number[]>(app, `
      m.state.transport.playing = true;
      const note = async (take, key, steps) => {
        // The note's press, as its note-on would have made it: the release names it.
        const press = m.state.nextPress++;
        m.state.presses.set(press, "1:" + key);
        m.state.recordOpen.set(press, { channel: 1, key, tick: 0, velocity: 0.8, take });
        m.hold(steps * 240);
        await ipc.invoke("channel_note", { channel: 1, key, on: false, velocity: 0, press });
      };
      await note(201, 70, 1);
      await edit({ kind: "setTimeSignature", beats: 3, unit: 4 });
      await edit({ kind: "setTempo", bpm: 77 });
      await note(202, 71, 25);
      const out = [steps()];
      await edit({ kind: "setTimeSignature", beats: 5, unit: 8 });
      await note(201, 72, 25); out.push(steps());
      await history(true); // signature
      await history(true); out.push(steps());
      await history(false); out.push(steps());
      await history(true); // second take
      await history(true); // tempo
      await history(true); // first signature
      await history(true); out.push(steps());
      return out;
    `);
    expect(out).toEqual([36, 36, 30, 36, 16]);
  });

  test("keeps_each_growths_bar_within_one_take", async ({ app }) => {
    // One take grows to 32 in 4/4; after a switch to 3/4 its next note grows nothing (it ends
    // inside 32), though in 3/4 it would round to 36. Redo must give 32 again.
    const out = await inPage<number[]>(app, `
      m.state.transport.playing = true;
      const note = async (take, key, steps) => {
        // The note's press, as its note-on would have made it: the release names it.
        const press = m.state.nextPress++;
        m.state.presses.set(press, "1:" + key);
        m.state.recordOpen.set(press, { channel: 1, key, tick: 0, velocity: 0.8, take });
        m.hold(steps * 240);
        await ipc.invoke("channel_note", { channel: 1, key, on: false, velocity: 0, press });
      };
      await note(301, 70, 25);
      await edit({ kind: "setTimeSignature", beats: 3, unit: 4 });
      await note(301, 71, 26);
      const out = [steps()];
      await history(true); // signature
      await history(true); out.push(steps());
      await history(false); out.push(steps());
      return out;
    `);
    expect(out).toEqual([32, 16, 32]);
  });
});
