// Owner checklist 1, 2 and 11: the step grid draws, lines up with the rows, and takes keys.
import type { Page } from "@playwright/test";
import { brightness, gridCells, clickCell, colourDistance, expect, grid, pixelsAt, project, soundsFor, test } from "./fixture";
import type { MockProject } from "./mockTauri";
import { openPatterns, patternChip } from "./patternHelpers";

const KIT = ["Kick", "Snare", "Hat", "Clap"];

/** The kit with hits at several velocities. */
function kitWithVelocities(): MockProject {
  const p = project(KIT, { 1: [0, 4, 8, 12], 2: [4, 12] });
  const hat = [0, 2, 4, 6, 8, 10, 12, 14].map((step, i) => ({
    channel: 3,
    tick: step * 240,
    velocity: [1, 0.25, 0.8, 0.5, 1, 0.25, 0.8, 0.5][i],
  }));
  p.pattern.notes.push(...hat, { channel: 4, tick: 12 * 240, velocity: 0.6 });
  return p;
}

const status = (page: Page) => page.getByTestId("step-grid-status");

test.describe("drawing (check 1)", () => {
  test.use({ seed: { project: kitWithVelocities(), files: soundsFor(KIT) } });

  test("lit steps, velocity fill, beat shading, the focus ring and the playhead", async ({ app, mock }, info) => {
    const g = grid(app);
    // A point in cell (row, step), offset from its centre.
    const cellPoint = await gridCells(app);
    const at = (row: number, step: number, dx = 0, dy = 0) => ({ x: cellPoint(row, step).x + dx, y: cellPoint(row, step).y + dy });
    await g.focus();
    for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight"]) await app.keyboard.press(key);
    await expect(status(app)).toHaveText("Hat, step 3, on, velocity 25%");
    await info.attach("rack-aria", { body: await app.getByRole("region", { name: "Channel rack" }).ariaSnapshot(), contentType: "text/yaml" });
    await g.screenshot({ path: info.outputPath("grid-focus.png") });
    const [empty1, empty5, lit, shadow, gap, v25top, v25bottom, v100top, ring, plainGap] = await pixelsAt(app, g, [
      at(0, 1), // an empty step in the first beat
      at(0, 5), // an empty step in the second beat
      at(0, 0), // a kick
      { x: cellPoint(0, 0).right + 1, y: cellPoint(0, 0).y }, // just right of the kick: its offset second ink
      { x: cellPoint(0, 1).right + 1, y: cellPoint(0, 1).y }, // the gap right of an empty step
      at(2, 2, 0, -10), // a hat at 25 %: the top stays dark
      at(2, 2, 0, 10), // ... the bottom is lit
      at(2, 0, 0, -10), // a hat at 100 %: lit to the top
      { x: cellPoint(2, 2).left - 2, y: cellPoint(2, 2).y }, // left of the focused hat: the focus ring
      { x: cellPoint(3, 6).left - 2, y: cellPoint(3, 6).y }, // left of an unfocused empty step
    ]);
    expect(colourDistance(lit, empty1), "a lit step stands out").toBeGreaterThan(150);
    expect(colourDistance(shadow, gap), "the lit step's offset shadow").toBeGreaterThan(100);
    expect(colourDistance(shadow, lit), "the shadow is a second ink").toBeGreaterThan(100);
    expect(colourDistance(v25bottom, v25top), "velocity 25 % fills only the bottom").toBeGreaterThan(150);
    expect(colourDistance(v100top, v25bottom), "velocity 100 % fills to the top").toBeLessThan(10);
    expect(colourDistance(empty1, empty5), "beats are shaded apart").toBeGreaterThan(5);
    expect(brightness(ring) - brightness(plainGap), "the focus ring").toBeGreaterThan(150);

    // The playhead: with the transport pinned at a step, exactly that column of empty snare
    // steps changes colour; it follows the position; Stop clears it.
    const snareRow = Array.from({ length: 16 }, (_, step) => step).filter((step) => step !== 4 && step !== 12);
    const before = await pixelsAt(app, g, snareRow.map((step) => at(1, step)));
    const playheadColumns = async () => {
      const now = await pixelsAt(app, g, snareRow.map((step) => at(1, step)));
      return snareRow.filter((_, i) => colourDistance(now[i], before[i]) > 20);
    };
    expect(await playheadColumns(), "no playhead while stopped").toEqual([]);
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(true);
    for (const step of [2, 9]) {
      await mock.eval(`(m) => m.hold(${step * 240 + 10})`);
      await expect.poll(playheadColumns, { message: `the playhead on step ${step + 1}` }).toEqual([step]);
    }
    await g.screenshot({ path: info.outputPath("grid-playing.png") });
    await app.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(playheadColumns, { message: "Stop clears the playhead" }).toEqual([]);
  });
});

test.describe("rows line up with the grid (check 2)", () => {
  /** Each row's centre against the centre of its grid row, in CSS pixels. One synchronous read in
   * the page: separate `boundingBox` calls per row race a scroll that is still settling. */
  const offsets = async (page: Page, names: string[]) => {
    const cellPoint = await gridCells(page);
    return page.evaluate(
      ({ names, centres }) => {
        const box = document.querySelector('canvas[aria-label="Step grid"]')?.getBoundingClientRect();
        if (!box) throw new Error("no grid");
        return names.map((name, row) => {
          const r = document.querySelector(`[role="group"][aria-label="${name}"]`)?.getBoundingClientRect();
          if (!r) throw new Error(`no row ${name}`);
          return Math.abs(r.y + r.height / 2 - (box.y + centres[row]));
        });
      },
      { names, centres: names.map((_, row) => cellPoint(row, 0).y) },
    );
  };

  for (const count of [1, 4, 12]) {
    const names = Array.from({ length: count }, (_, i) => `Sound ${i + 1}`);
    test.describe(`${count} channel(s)`, () => {
      test.use({ seed: { project: project(names, { 1: [0, 8] }, {}), files: soundsFor(names) } });
      test("every row centre matches its grid row", async ({ app }, info) => {
        for (const d of await offsets(app, names)) expect(d).toBeLessThanOrEqual(1);
        await app.getByRole("region", { name: "Channel rack" }).screenshot({ path: info.outputPath(`rows-${count}.png`) });
      });
    });
  }

  const MISSING = ["Kick", "Lost Snare", "Hat"];
  test.describe("with a missing sample", () => {
    // "Lost Snare" has no sample in the project file: its row says Missing and offers Relink.
    const lost = project(MISSING);
    lost.channels[1].embedded = false;
    test.use({ seed: { project: lost, files: soundsFor(["Kick", "Hat"]) } });
    test("the Missing row keeps the rows aligned", async ({ app }, info) => {
      await expect(app.getByRole("button", { name: "Edit the Lost Snare sampler" })).toBeVisible();
      for (const d of await offsets(app, MISSING)) expect(d).toBeLessThanOrEqual(1);
      await app.getByRole("region", { name: "Channel rack" }).screenshot({ path: info.outputPath("rows-missing.png") });
    });
  });

  const MANY = Array.from({ length: 24 }, (_, i) => `Sound ${i + 1}`);
  test.describe("after scrolling both ways", () => {
    const long = project(MANY, { 1: [0], 24: [63] });
    long.pattern.steps = 64;
    test.use({ seed: { project: long, files: soundsFor(MANY) }, viewport: { width: 900, height: 560 } });

    /** How far the grid's scrolling ancestors are scrolled, summed: [left, top]. */
    const scrolled = (page: Page) =>
      grid(page).evaluate((el) => {
        let [left, top] = [0, 0];
        for (let n: HTMLElement | null = el.parentElement; n; n = n.parentElement) {
          left += n.scrollLeft;
          top += n.scrollTop;
        }
        return [left, top];
      });

    test("playback pages the steps without moving names or interrupting a velocity drag", async ({ app, mock }) => {
      const rack = app.getByRole("region", { name: "Channel rack" });
      const name = rack.getByRole("group", { name: "Sound 1", exact: true });
      const x = (await name.boundingBox())!.x;
      const scroll = () => rack.locator(".rack-grid").evaluate(el => el.scrollLeft);
      const canvas = grid(app);
      const first = (await gridCells(app))(0, 0);
      const box = (await canvas.boundingBox())!;
      await app.mouse.move(box.x + first.x, box.y + first.y);
      await app.mouse.down();
      await app.mouse.move(box.x + first.x, box.y + first.y + 12);
      try {
        await mock.eval("m => { m.pauseLive(true); m.state.transport.playing = true; m.hold(63 * 240); m.injectLive(true); }");
        await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        expect(await scroll()).toBe(0);
      } finally { await app.mouse.up(); }
      await expect.poll(scroll).toBeGreaterThan(0);
      expect((await name.boundingBox())!.x).toBe(x);
      await mock.eval("m => { m.hold(0); m.injectLive(true); }");
      await expect.poll(scroll).toBe(0);
      await mock.eval("m => { m.state.transport.playing = false; m.injectLive(false); }");
    });

    test("manual scrolling pauses paging until the playhead catches up or Play starts", async ({ app, mock }) => {
      const area = app.locator(".rack-grid");
      const left = () => area.evaluate(el => el.scrollLeft);
      const settle = () => app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const play = async (step: number) => {
        await mock.eval(`m => { m.pauseLive(true); m.state.transport.playing = true; m.hold(${step * 240}); m.injectLive(true); }`);
        await settle();
      };
      await play(0);
      await area.evaluate(el => { el.scrollLeft = 460; });
      await settle();
      const chosen = await left();
      expect(chosen).toBe(460);
      for (const step of [1, 2, 3, 4]) {
        await play(step);
        expect(await left()).toBe(chosen);
      }
      await play(22);
      expect(await left()).toBe(chosen);
      await play(63);
      await expect.poll(left).toBeGreaterThan(chosen);
      await area.evaluate(el => { el.scrollLeft = 0; });
      await settle();
      await play(62);
      expect(await left()).toBe(0);
      await mock.eval("m => { m.state.transport.playing = false; m.injectLive(false); }");
      await settle();
      await play(62);
      await expect.poll(left).toBeGreaterThan(0);

      // A stop and restart can coalesce before the next animation frame. A new
      // flash in the same step still needs to return to the playhead's page.
      await play(63);
      await area.evaluate(el => { el.scrollLeft = 0; });
      await settle();
      await mock.eval("m => { m.state.transport.playing = false; m.injectLive(false); m.state.transport.playing = true; m.hold(63 * 240 + 100); m.injectLive(true); }");
      await expect.poll(left).toBeGreaterThan(0);
    });

    for (const [side, other] of [[".rack-grid", ".waiting-grid"], [".waiting-grid", ".rack-grid"]]) {
      test(`scrolling ${side} on at once wins over the position both sides still pass on`, async ({ app }) => {
        await app.locator(side).evaluate(el => new Promise<void>(resolve => {
          el.addEventListener("scroll", () => {
            el.scrollLeft = 120;
            requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          }, { once: true });
          el.scrollLeft = 460;
        }));
        for (const each of [side, other]) expect(await app.locator(each).evaluate(el => el.scrollLeft)).toBe(120);
      });
    }

    test("the last row returns from maximized Notes at the grid's position", async ({ app }) => {
      const area = app.locator(".rack-grid"), strip = app.locator(".waiting-grid");
      await app.keyboard.press("F7");
      await app.getByRole("button", { name: "Maximize notes" }).click();
      await expect(strip).toBeHidden();
      const end = await area.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft; });
      expect(end).toBeGreaterThan(0);
      await app.keyboard.press("F6");
      await expect(strip).toBeVisible();
      await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await area.evaluate(el => el.scrollLeft)).toBe(end);
      expect(await strip.evaluate(el => el.scrollLeft)).toBe(end);
    });

    test("rows stay aligned after vertical and horizontal scrolls", async ({ app }, info) => {
      const g = grid(app);
      await g.hover({ position: { x: 40, y: 40 } });
      await app.mouse.wheel(0, 600);
      await app.mouse.wheel(900, 0);
      // It really scrolled both ways, and the last channel and the last step came into view.
      await expect.poll(() => scrolled(app)).toEqual([expect.any(Number), expect.any(Number)]);
      await expect.poll(async () => (await scrolled(app)).every((d) => d > 0), { message: "scrolled both ways" }).toBe(true);
      await expect(app.getByRole("group", { name: "Sound 24", exact: true })).toBeInViewport();
      for (const d of await offsets(app, MANY)) expect(d).toBeLessThanOrEqual(1);
      await app.screenshot({ path: info.outputPath("rows-scrolled.png") });
      await g.hover({ position: { x: 40, y: 40 } });
      await app.mouse.wheel(-900, 0);
      await app.mouse.wheel(0, -600);
      await expect.poll(() => scrolled(app)).toEqual([0, 0]);
      for (const d of await offsets(app, MANY)) expect(d).toBeLessThanOrEqual(1);
    });
  });
});

test.describe("grid keys and the right button (check 11)", () => {
  test.use({ seed: { project: project(KIT, { 1: [0] }), files: soundsFor(KIT) } });

  test("arrows, Enter, Delete, Alt+Up/Down, Space and Cmd+S", async ({ app, mock }) => {
    const g = grid(app);
    await g.focus();
    await expect(status(app)).toHaveText("Kick, step 1, on, velocity 80%");
    await app.keyboard.press("ArrowRight");
    await app.keyboard.press("ArrowDown");
    await expect(status(app)).toHaveText("Snare, step 2, off");
    await app.keyboard.press("Enter");
    await expect(status(app)).toHaveText("Snare, step 2, on, velocity 80%");
    await app.keyboard.press("Alt+ArrowUp");
    await expect(status(app)).toHaveText("Snare, step 2, on, velocity 90%");
    await app.keyboard.press("Alt+ArrowDown");
    await app.keyboard.press("Alt+ArrowDown");
    await expect(status(app)).toHaveText("Snare, step 2, on, velocity 70%");
    await app.keyboard.press("Delete");
    await expect(status(app)).toHaveText("Snare, step 2, off");
    await app.keyboard.press("End");
    await app.keyboard.press("Home");
    await expect(status(app)).toHaveText("Snare, step 1, off");
    // Space is play/stop while the grid has focus.
    await app.keyboard.press("Space");
    await expect.poll(() => mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(true);
    await app.keyboard.press("Space");
    await expect.poll(() => mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(false);
    // Cmd+S on an untitled project asks where, then saves there.
    await mock.eval("(m) => m.queueDialog('/qa/projects/Keys test.grooviq')");
    await app.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => mock.view().then((v) => v.path)).toBe("/qa/projects/Keys test.grooviq");
    expect((await mock.view()).dirty).toBe(false);
    await expect(g).toBeFocused();
  });

  test("a right click clears a step and opens no context menu", async ({ app, mock }) => {
    await app.evaluate(() => {
      const w = window as unknown as { contextDefault: boolean[] };
      w.contextDefault = [];
      window.addEventListener("contextmenu", (e) => w.contextDefault.push(e.defaultPrevented));
    });
    await clickCell(app, 0, 0, "right");
    await expect.poll(() => mock.view().then((v) => v.pattern.cells["1"][0])).toBeNull();
    // Right-clicking an empty step changes nothing.
    await clickCell(app, 1, 3, "right");
    expect(await app.evaluate(() => (window as unknown as { contextDefault: boolean[] }).contextDefault)).toEqual([true, true]);
    expect((await mock.calls("project_edit")).map((c) => c.args.edit)).toEqual([{ kind: "clearStep", channel: 1, step: 0 }]);
  });

  test("a click toggles and a vertical drag sets the velocity", async ({ app, mock }) => {
    await clickCell(app, 2, 5);
    await expect.poll(() => mock.view().then((v) => v.pattern.cells["3"][5])).toBe(0.8);
    const box = await grid(app).boundingBox();
    if (!box) throw new Error("no grid");
    const p = (await gridCells(app))(2, 5);
    await app.mouse.move(box.x + p.x, box.y + p.y);
    await app.mouse.down();
    await app.mouse.move(box.x + p.x, box.y + p.y + 40, { steps: 8 });
    await app.mouse.up();
    await expect.poll(() => mock.view().then((v) => v.pattern.cells["3"][5])).toBeLessThan(0.8);
  });
});

test.describe("keyboard velocity", () => {
  const song = project(["Kick"], { 1: [0] });
  song.patterns = [song.pattern, { ...song.pattern, id: 2, name: "Other", notes: [] }];
  song.nextId = 3;
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });

  test.beforeEach(async ({ app }) => {
    await grid(app).focus();
    await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  });

  async function hold(app: Page, arrow = "ArrowDown") {
    await app.keyboard.down("Alt");
    await app.keyboard.down(arrow);
    await app.keyboard.down(arrow);
    await app.keyboard.up("Alt");
    await app.clock.runFor(32);
  }

  test("a hold previews without writing and releases one reversible edit", async ({ app, mock }) => {
    await hold(app, "ArrowUp");
    expect(await mock.calls("project_edit")).toHaveLength(0);
    expect((await mock.view()).pattern.cells["1"][0]).toBe(0.8);
    await expect(status(app)).toContainText("100%");
    await app.keyboard.up("ArrowUp");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(1);
    expect((await mock.calls("project_edit")).map(c => c.args.edit)).toEqual([
      { kind: "setStepVelocity", channel: 1, step: 0, velocity: 1 },
    ]);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.8);
    await app.keyboard.press("Alt+ArrowDown");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.7);
    expect(await mock.calls("project_edit")).toHaveLength(2);
  });

  test("Escape restores the step and ignores late repeats", async ({ app, mock }) => {
    const cell = (await gridCells(app))(0, 0);
    const fill = async () => (await pixelsAt(app, grid(app), [{ x: cell.x, y: cell.top + 0.3 * (cell.bottom - cell.top) }]))[0];
    const original = await fill();
    await hold(app);
    await expect(status(app)).toContainText("60%");
    await expect.poll(async () => colourDistance(await fill(), original)).toBeGreaterThan(100);
    await app.keyboard.press("Escape");
    await app.keyboard.down("Alt");
    await app.keyboard.down("ArrowDown");
    await app.keyboard.up("ArrowDown");
    await app.keyboard.up("Alt");
    await app.clock.runFor(500);
    await expect(status(app)).toContainText("80%");
    await expect.poll(async () => colourDistance(await fill(), original)).toBeLessThan(10);
    expect(await mock.calls("project_edit")).toHaveLength(0);
  });

  test("a repeat at the velocity limit still starts the pause timer", async ({ app, mock }) => {
    await app.keyboard.press("Alt+ArrowUp");
    await expect(status(app)).toContainText("90%");
    await hold(app, "ArrowUp");
    await app.clock.runFor(268);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(1);
    await app.keyboard.up("ArrowUp");
    expect(await mock.calls("project_edit")).toHaveLength(2);
  });

  test("a repeat after the pause starts from the submitted velocity even behind a busy queue", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await hold(app);
      await app.clock.runFor(267);
      expect(await mock.calls("project_edit")).toHaveLength(0);
      await app.clock.runFor(1);
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      await app.keyboard.down("Alt");
      await app.keyboard.down("ArrowDown");
      await app.keyboard.up("Alt");
      await expect(status(app)).toContainText("50%");
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.6);
    await expect(status(app)).toContainText("50%");
    await app.keyboard.up("ArrowDown");
    await app.clock.runFor(500);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.5);
    expect(await mock.calls("project_edit")).toHaveLength(2);
  });

  for (const move of ["ArrowRight", "click"]) {
    test("stores a held step before " + move, async ({ app, mock }) => {
      await hold(app);
      if (move === "click") await clickCell(app, 0, 1);
      else await app.keyboard.press("ArrowRight");
      await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.6);
      await app.keyboard.up("ArrowDown");
      await app.clock.runFor(500);
      const edits = (await mock.calls("project_edit")).map(c => c.args.edit);
      expect(edits).toEqual([
        { kind: "setStepVelocity", channel: 1, step: 0, velocity: 0.6 },
        ...(move === "click" ? [{ kind: "toggleStep", channel: 1, step: 1 }] : []),
      ]);
    });
  }

  test.describe("a disappearing row", () => {
    test.use({ seed: { project: project(["Kick", "Hat"], { 1: [0] }), files: soundsFor(["Kick", "Hat"]) } });

    test("removing the focused channel retires the held velocity", async ({ app, mock }) => {
      await hold(app);
      await expect(status(app)).toContainText("60%");
      // An outside edit publishes notes-changed without blurring the canvas.
      await app.evaluate(async () => {
        const { invoke } = (window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> };
        }).__TAURI_INTERNALS__;
        await invoke("project_edit", { generation: 0, edit: { kind: "removeChannel", channel: 1 } });
      });
      await expect(status(app)).toContainText("Hat, step 1, off");
      await app.keyboard.up("ArrowDown");
      await app.clock.runFor(500);
      expect((await mock.calls("project_edit")).map(c => c.args.edit)).toEqual([{ kind: "removeChannel", channel: 1 }]);
      const at = await gridCells(app);
      const [first, empty] = await pixelsAt(app, grid(app), [at(0, 0), at(0, 1)]);
      expect(colourDistance(first, empty)).toBeLessThan(10);
    });
  });

  test("the keyboard preview takes over a drag waiting for its reply", async ({ app, mock }) => {
    const canvas = grid(app);
    const cell = (await gridCells(app))(0, 0);
    const box = (await canvas.boundingBox())!;
    const sample = async () => (await pixelsAt(app, canvas, [{ x: cell.x, y: cell.top + 0.6 * (cell.bottom - cell.top) }]))[0];
    const lit = await sample();
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await app.mouse.move(box.x + cell.x, box.y + cell.y);
      await app.mouse.down();
      await app.mouse.move(box.x + cell.x, box.y + cell.y + 50);
      await app.mouse.up();
      await app.clock.runFor(32);
      await expect.poll(async () => colourDistance(await sample(), lit)).toBeGreaterThan(100);
      await hold(app, "ArrowUp");
      await expect(status(app)).toContainText("50%");
      await expect.poll(async () => colourDistance(await sample(), lit)).toBeLessThan(10);
      await app.keyboard.up("ArrowUp");
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.5);
  });

  test("an older reply cannot clear the second paused velocity", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await hold(app);
      await app.clock.runFor(300);
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      await app.keyboard.down("Alt");
      await app.keyboard.down("ArrowDown");
      await app.keyboard.up("Alt");
      await app.clock.runFor(300);
      // The first command already holds its promise. Block its successor separately.
      await mock.eval("m => { m.releaseCommand('project_edit'); m.holdCommand('project_edit'); }");
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(2);
      await app.clock.runFor(64);
      expect((await mock.view()).pattern.cells["1"][0]).toBe(0.6);
      await expect(status(app)).toContainText("50%");
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await app.keyboard.up("ArrowDown");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.5);
    expect(await mock.calls("project_edit")).toHaveLength(2);
  });

  for (const action of ["Undo", "Save", "switch pattern"]) {
    test("commits before " + action, async ({ app, mock }) => {
      await hold(app);
      expect(await mock.calls("project_edit")).toHaveLength(0);
      if (action === "Undo") {
        await app.keyboard.press("ControlOrMeta+z");
        await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
        expect((await mock.view()).pattern.cells["1"][0]).toBe(0.8);
        await app.keyboard.press("ControlOrMeta+Shift+z");
      } else if (action === "Save") {
        await mock.eval("m => m.queueDialog('/qa/step.grooviq')");
        await app.keyboard.press("ControlOrMeta+s");
        await expect.poll(async () => (await mock.view()).path).toBe("/qa/step.grooviq");
        expect(await mock.eval("m => m.file('/qa/step.grooviq').project.pattern.notes[0].velocity")).toBe(0.6);
      } else {
        // Opening with ArrowDown would release the velocity key still held by this test.
        const openList = async () => {
          const chip = patternChip(app);
          await chip.click();
          await expect(chip).toHaveAttribute("aria-expanded", "true");
          return openPatterns(app);
        };
        const list = await openList();
        await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.6);
        expect(await mock.calls("project_edit")).toHaveLength(1);
        await list.getByRole("button", { name: "Other", exact: true }).click();
        await expect.poll(() => mock.eval("m => m.view().pattern.id")).toBe(2);
        expect((await mock.view()).pattern.cells["1"][0]).toBeNull();
        await (await openList()).getByRole("button", { name: song.pattern.name, exact: true }).click();
      }
      await app.keyboard.up("ArrowDown");
      await app.clock.runFor(500);
      await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).toBe(0.6);
      expect(await mock.calls("project_edit")).toHaveLength(1);
    });
  }
});
