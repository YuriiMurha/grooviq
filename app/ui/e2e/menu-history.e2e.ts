import { clickCell, expect, soundsFor, test } from "./fixture";
import { at, openRoll, sessionNotes, twoChannels } from "./rollHelpers";
import type { CommandMap } from "../src/api/generated/contract";

test.use({ seed: { project: twoChannels([]) } });
// Inject the shell event, not a DOM keyboard event. This proves browser routing only;
// AppKit menu selection and native first responder still need an owner hand check.
// Seed one native edit: character-by-character typing has browser-dependent undo grouping.
test("menu history changes grid and roll notes once, preserving browser text history", async ({ app, mock }) => {
  const menu = (redo = false) => mock.emit("edit-history", redo);
  await clickCell(app, 0, 0);
  await clickCell(app, 0, 4);
  await menu();
  await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60]]);
  await menu(true);
  await expect.poll(() => sessionNotes(mock)).toHaveLength(2);
  await openRoll(app);
  const point = await at(app, 1920, 64);
  await app.mouse.click(point.x, point.y);
  await expect.poll(() => sessionNotes(mock)).toHaveLength(3);
  await menu();
  await expect.poll(() => sessionNotes(mock)).toHaveLength(2);
  await menu(true);
  await expect.poll(() => sessionNotes(mock)).toHaveLength(3);

  for (const tag of ["input", "textarea", "div"]) {
    await app.evaluate((tag) => {
      const field = document.createElement(tag);
      field.id = "history-field";
      if (tag === "div") field.contentEditable = "true";
      field.style.cssText = "position:fixed;top:0;left:0;z-index:99999;background:white;color:black";
      document.body.append(field);
      field.focus();
    }, tag);
    const field = app.locator("#history-field");
    await app.keyboard.insertText("hello");
    const value = () => field.evaluate((el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent);
    await expect.poll(value).toBe("hello");
    // A malformed native payload stays on the raw bridge and cannot undo text.
    await mock.eval('m => m.emit("edit-history", 0)');
    expect(await value()).toBe("hello");
    // Model temporary DOM blur only; this does not synthesize AppKit first responder.
    await field.evaluate((el) => (el as HTMLElement).blur());
    await menu();
    await expect.poll(value).toBe("");
    await expect.poll(() => sessionNotes(mock)).toHaveLength(3);
    await menu(true);
    await expect.poll(value).toBe("hello");
    await expect.poll(() => sessionNotes(mock)).toHaveLength(3);
    await field.evaluate((el) => el.remove());
  }
});

test.describe("a routed channel in global history", () => {
  const master = { id: 0, name: "Master", output: null, inserts: [], level: { db: 0 }, pan: 0, mute: false, solo: false };
  test.use({ seed: { project: twoChannels([], { mixer: {
    mode: "routed", tracks: [master, { ...master, id: 3, name: "Bass bus", output: 0 }], sends: [], sidechains: [],
    sources: [{ source: { channel: 1 }, destination: 3 }], nextTrackId: 4, nextInsertId: 1, nextSendId: 1,
  } }) } });

  test("global history restores a removed rack row and its notes without reopening an editor", async ({ app, mock }) => {
    await clickCell(app, 0, 0);
    await clickCell(app, 1, 4);
    const before = await mock.view();
    const routes = () => mock.eval("m => m.state.project.mixer.sources");
    const assignment = [{ source: { channel: 1 }, destination: 3 }];
    expect(await routes()).toEqual(assignment);
    const editor = app.getByRole("dialog", { name: "Bass synth" });
    await app.getByRole("button", { name: "Edit the Bass synth" }).click();
    await expect(editor).toBeVisible();
    const bass = app.getByRole("button", { name: /^Bass / });
    await bass.focus();
    await app.keyboard.press("Delete");
    await app.getByRole("dialog", { name: "Remove Bass?" }).getByRole("button", { name: "Remove" }).click();
    await expect(bass).toHaveCount(0);
    await expect(editor).toHaveCount(0);
    expect(await routes()).toEqual([]);
    await expect.poll(() => sessionNotes(mock)).toEqual([[2, 960, 240, 60]]);

    await mock.emit("edit-history", false);
    await expect(bass).toBeVisible();
    await expect.poll(() => sessionNotes(mock)).toEqual([[1, 0, 240, 60], [2, 960, 240, 60]]);
    const restored = await mock.view();
    expect(restored.channels).toEqual(before.channels);
    expect(await routes()).toEqual(assignment);
    expect(restored.generation).toBe(before.generation);
    expect(restored.notesRevision).toBeGreaterThan(before.notesRevision);
    await expect(editor).toHaveCount(0);

    await mock.emit("edit-history", true);
    await expect(bass).toHaveCount(0);
    expect(await routes()).toEqual([]);
    await expect.poll(() => sessionNotes(mock)).toEqual([[2, 960, 240, 60]]);
  });
});

test.describe("a replacement instrument in global history", () => {
  test.use({ seed: { project: twoChannels([]), files: soundsFor(["Replacement"]) } });

  for (const kind of ["sampler", "synth"] as const) {
    test(`global history undoes a ${kind} add before restoring the removed rack row`, async ({ app, mock }) => {
      const bass = app.getByRole("button", { name: /^Bass / });
      await bass.focus();
      await app.keyboard.press("Delete");
      await app.getByRole("dialog", { name: "Remove Bass?" }).getByRole("button", { name: "Remove" }).click();
      await expect(bass).toHaveCount(0);

      const name = kind === "sampler" ? "Replacement" : "Init";
      const added = app.getByRole("button", { name: new RegExp(`^${name} `) });
      if (kind === "sampler") {
        await mock.eval("m => m.drag(['/qa/sounds/Replacement.wav'], true)");
      } else {
        await app.getByRole("button", { name: "+ Add channel" }).click();
        await app.getByRole("menuitem", { name: name, exact: true }).click();
      }
      await expect(added).toBeVisible();
      const original = (await mock.view()).channels;

      await mock.emit("edit-history", false);
      await expect(added).toHaveCount(0);
      await expect(bass).toHaveCount(0);
      await mock.emit("edit-history", false);
      await expect(bass).toBeVisible();
      await mock.emit("edit-history", true);
      await expect(bass).toHaveCount(0);
      await mock.emit("edit-history", true);
      await expect(added).toBeVisible();
      expect((await mock.view()).channels).toEqual(original);
    });
  }

  test("global history restores automation retained after a pattern was deleted", async ({ app, mock }) => {
    await app.getByRole("button", { name: "+ Add channel" }).click();
    await app.getByRole("menuitem", { name: "Init", exact: true }).click();
    const added = app.getByRole("button", { name: /^Init / });
    await expect(added).toBeVisible();
    const channel = (await mock.view()).channels.at(-1)!.id;
    const authored = await app.evaluate(async (channel) => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: {
        invoke<C extends keyof CommandMap>(command: C, args: CommandMap[C]["args"]): Promise<CommandMap[C]["reply"]>;
      } }).__TAURI_INTERNALS__;
      const list = await invoke("pattern_list", undefined);
      const created = await invoke("pattern_edit", { generation: list.generation, revision: list.revision, edit: { kind: "create", name: "Spare" } });
      if (created.status !== "applied") throw new Error(created.message);
      const spare = created.state.patterns.find(pattern => pattern.name === "Spare")!.id;
      const edit = async (operations: unknown[]) => {
        const { generation, revision } = await invoke("arrangement_view", { offset: 0, limit: 32 });
        const result = await invoke("arrangement_edit", { generation, revision, editsJson: JSON.stringify(operations) });
        if (result.status !== "applied") throw new Error(result.message ?? "Arrangement edit refused");
        return result.createdIds;
      };
      const [track] = await edit([{ kind: "createTrack", name: "Automation", color: 2 }]);
      await edit([{ kind: "createClip", track, name: "Pan", startTick: 240, muted: false, content: {
        type: "automation", target: { type: "channelPan", channel }, priority: 0, offsetTick: 20, lengthTicks: 240,
        points: [{ tick: 40, value: -0.5, mode: "hold" }],
      } }]);
      const [temporary] = await edit([{ kind: "createClip", track, name: "Temporary", startTick: 0, muted: false,
        content: { type: "pattern", pattern: spare, offsetTick: 0, lengthTicks: 960 } }]);
      await edit([{ kind: "deleteClip", clip: temporary }]);
      const current = await invoke("pattern_list", undefined);
      const deleted = await invoke("pattern_edit", { generation: current.generation, revision: current.revision,
        edit: { kind: "delete", pattern: spare } });
      if (deleted.status !== "applied") throw new Error(deleted.message);
      return (await invoke("arrangement_view", { offset: 0, limit: 32 })).clips;
    }, channel);
    expect(authored).toHaveLength(1);
    const clips = () => mock.eval("m => m.state.project.arrangement.clips");
    const internal = await clips();
    // Pattern creation and deletion now occupy their own places around the
    // Playlist edits. The temporary clip and its deletion remain reversible.
    const step = async (redo: boolean) => {
      const revision = () => mock.eval<number>("m => m.workspaceSnapshot().revision");
      const before = await revision();
      await mock.emit("edit-history", redo);
      await expect.poll(revision).toBe(before + 1);
    };
    const hasSpare = () => mock.eval<boolean>("m => m.patterns().some(p => p.name === 'Spare')");
    await step(false); // Delete the spare pattern.
    expect(await hasSpare()).toBe(true);
    await step(false); // Delete its temporary clip.
    expect(await clips()).toHaveLength(2);
    await step(false); // Place that clip.
    expect(await clips()).toEqual(internal);
    await step(false); // Place the automation.
    expect(await clips()).toEqual([]);
    await step(false); // Create the Playlist track.
    await step(false); // Create the spare pattern.
    expect(await hasSpare()).toBe(false);
    await step(false); // Add the instrument.
    await expect(added).toHaveCount(0);
    expect(await clips()).toEqual([]);
    await step(true);
    await expect(added).toBeVisible();
    await step(true);
    expect(await hasSpare()).toBe(true);
    await step(true);
    await step(true);
    expect(await clips()).toEqual(internal);
    await step(true);
    expect(await clips()).toHaveLength(2);
    await step(true);
    await step(true);
    expect(await hasSpare()).toBe(false);
    expect(await clips()).toEqual(internal);
  });
});

for (const tag of ["input", "textarea", "div"]) {
  test(`text focus survives an unrelated live render: ${tag}`, async ({ app, mock }) => {
    await clickCell(app, 0, 0); await clickCell(app, 0, 4);
    await mock.eval("m => m.pauseLive(true)");
    await app.evaluate((tag) => {
      const field=document.createElement(tag); field.id="render-history-field";
      if(tag==="div") field.contentEditable="true";
      field.style.cssText="position:fixed;top:0;left:0;z-index:99999";
      document.body.append(field); field.focus();
    },tag);
    const field=app.locator("#render-history-field");
    const value=()=>field.evaluate(el=>el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement?el.value:el.textContent);
    await app.keyboard.insertText("hello");
    await expect.poll(value).toBe("hello");
    for(const redo of [false,true]) {
      await field.evaluate(el=>(el as HTMLElement).blur());
      await mock.eval(`m => m.injectLive(${!redo})`);
      await expect(app.getByRole("button",{name:"Play",exact:true})).toHaveAttribute("aria-pressed",String(!redo));
      await app.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      await mock.emit("edit-history", redo);
      await expect.poll(value).toBe(redo?"hello":"");
      await expect.poll(()=>sessionNotes(mock)).toHaveLength(2);
    }
  });
}
