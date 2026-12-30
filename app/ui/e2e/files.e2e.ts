// Owner checklist 4, 5, 7, 8, 13 and 14: dropping files, previews, unsaved changes on close,
// recovery, export and a held Cmd+S, through the UI (the shell's own part runs in the real app
// in silent mode).
import { clickCell, expect, project, soundsFor, test, type Mock } from "./fixture";

const KIT = ["Kick", "Snare", "Hat"];
const kitSeed = { project: project(KIT, { 1: [0, 8] }), files: soundsFor(KIT) };
/** The channel rows the rack shows, top to bottom. */
const rows = (app: import("@playwright/test").Page) =>
  app.getByRole("region", { name: "Channel rack" }).getByRole("group").filter({ has: app.locator(".channel-name") })
    .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
const sounding = (cmd: string, args: Record<string, unknown>) =>
  cmd === "transport_play" ||
  cmd === "synth_note" ||
  (cmd === "channel_note" && args.on === true) ||
  (cmd === "test_tone" && args.on === true) ||
  (cmd === "channel_preview" && args.on === true);

async function makeDirty(mock: Mock, app: import("@playwright/test").Page) {
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await expect.poll(() => mock.view().then((v) => v.dirty)).toBe(true);
}

async function observeEscape(app: import("@playwright/test").Page) {
  return app.evaluateHandle(() => {
    const start = performance.now();
    const controller = new AbortController();
    const findDialog = () =>
      Array.from(document.querySelectorAll('[role="dialog"][aria-labelledby]')).find((element) => {
        const label = element.getAttribute("aria-labelledby");
        return label !== null && document.getElementById(label)?.textContent?.trim() === "Save changes?";
      });
    const describe = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return target === window ? "#window" : target === document ? "#document" : null;
      return {
        tag: target.localName,
        id: target.id.slice(0, 120) || undefined,
        class: target.getAttribute("class")?.slice(0, 120),
        role: target.getAttribute("role")?.slice(0, 120),
        label: target.getAttribute("aria-label")?.slice(0, 120),
        button: target.localName === "button" ? target.textContent?.trim().slice(0, 80) : undefined,
      };
    };
    const snapshot = (dialog: Element | undefined) => {
      const active = document.activeElement;
      return {
        hasFocus: document.hasFocus(),
        dialogPresent: dialog !== undefined,
        active: describe(active),
        activeInDialog: dialog?.contains(active) ?? false,
      };
    };
    const initial = snapshot(findDialog());
    const events: Array<ReturnType<typeof snapshot> & {
      ms: number;
      type: string;
      key?: string;
      isTrusted: boolean;
      target: ReturnType<typeof describe>;
      targetInDialog: boolean;
      pathIncludesDialog: boolean;
      cancelable: boolean;
      defaultPrevented: boolean;
    }> = [];
    let dropped = 0;
    let untrustedEscapeEvents = 0;
    const record = (event: Event) => {
      const key = event instanceof KeyboardEvent ? event.key : undefined;
      if (key !== undefined && key !== "Escape") return;
      if (!event.isTrusted) {
        if (key === "Escape") untrustedEscapeEvents++;
        return;
      }
      if (events.length === 32) {
        dropped++;
        return;
      }
      const dialog = findDialog();
      events.push({
        ms: Math.round((performance.now() - start) * 10) / 10,
        type: event.type,
        key,
        isTrusted: event.isTrusted,
        target: describe(event.target),
        targetInDialog: event.target instanceof Node && (dialog?.contains(event.target) ?? false),
        pathIncludesDialog: dialog !== undefined && event.composedPath().includes(dialog),
        cancelable: event.cancelable,
        defaultPrevented: event.defaultPrevented,
        ...snapshot(dialog),
      });
    };
    // React Modal stops Escape propagation. Capture sees arrival, and defaultPrevented
    // describes this point in dispatch rather than proving the handler ran.
    try {
      for (const type of ["focusin", "focusout", "keydown", "keyup"]) {
        window.addEventListener(type, record, { capture: true, passive: true, signal: controller.signal });
      }
    } catch (error) {
      controller.abort();
      throw error;
    }
    return (collect: boolean) => {
      controller.abort();
      if (collect) return { initial, events, dropped, untrustedEscapeEvents, final: snapshot(findDialog()) };
    };
  });
}

test.describe("dropping files on the window (check 4)", () => {
  test.use({
    seed: {
      files: {
        "/qa/drop/Boom.wav": { kind: "sample" },
        "/qa/drop/Tick.flac": { kind: "sample" },
        "/qa/drop/notes.txt": { kind: "text" },
        "/qa/drop/Loops": { kind: "folder" },
        "/qa/drop/Shaker.ogg": { kind: "sample" },
      },
    },
  });

  test("the outline shows while hovering; channels come in drop order; others give a message", async ({ app, mock }, info) => {
    const rack = app.getByRole("region", { name: "Channel rack" });
    await mock.eval("(m) => m.drag(['/qa/drop/Boom.wav'], false)");
    await mock.eval("(m) => m.emit('tauri://drag-enter', { paths: ['/qa/drop/Boom.wav'], position: { x: 1, y: 1 } })");
    await expect(rack).toHaveClass(/drop-over/);
    await app.screenshot({ path: info.outputPath("drop-hover.png") });
    await mock.eval("(m) => m.emit('tauri://drag-leave', null)");
    await expect(rack).not.toHaveClass(/drop-over/);
    await mock.eval(
      "(m) => m.drag(['/qa/drop/Boom.wav', '/qa/drop/notes.txt', '/qa/drop/Tick.flac', '/qa/drop/Loops', '/qa/drop/Shaker.ogg'], true)",
    );
    await expect.poll(() => rows(app)).toEqual(["Boom", "Tick", "Shaker"]);
    await expect(rack).not.toHaveClass(/drop-over/);
    const messages = app.getByRole("status", { name: "Messages" });
    await expect(messages).toContainText('"notes.txt": This file is not a sound Grooviq can open');
    await expect(messages).toContainText('"Loops" could not be read: not a regular file.');
    await app.screenshot({ path: info.outputPath("drop-done.png") });
  });

  test("+ Add channel takes several files in the order picked", async ({ app, mock }) => {
    await mock.eval("(m) => m.queueDialog(['/qa/drop/Shaker.ogg', '/qa/drop/Boom.wav'])");
    await app.getByRole("button", { name: "+ Add channel" }).click();
    await app.getByRole("menuitem", { name: "Sample…" }).click();
    await expect.poll(() => rows(app)).toEqual(["Shaker", "Boom"]);
  });
});

test.describe("previews and silence (check 5)", () => {
  test.use({ seed: { ...kitSeed, files: { ...kitSeed.files, "/qa/projects/Other.grooviq": { kind: "project", project: project(KIT, { 2: [4] }) } } } });

  test("nothing sounds on launch or when a project opens", async ({ app, mock }) => {
    await app.waitForTimeout(500);
    await mock.eval("(m) => m.queueDialog('/qa/projects/Other.grooviq')");
    await app.keyboard.press("ControlOrMeta+o");
    await expect.poll(() => mock.view().then((v) => v.path)).toBe("/qa/projects/Other.grooviq");
    await app.waitForTimeout(300);
    const calls = await mock.calls();
    expect(calls.filter((c) => sounding(c.cmd, c.args)).map((c) => c.cmd)).toEqual([]);
  });

  test("holding a channel name previews it; releasing, inside or outside, stops it", async ({ app, mock }) => {
    const kick = app.getByRole("button", { name: /^Kick / });
    const previews = async () => (await mock.calls("channel_preview")).map((c) => c.args.on);
    await kick.hover();
    await app.mouse.down();
    await expect.poll(previews).toEqual([true]);
    await app.mouse.up();
    await expect.poll(previews).toEqual([true, false]);
    // Released outside the name.
    await kick.hover();
    await app.mouse.down();
    await app.mouse.move(600, 700, { steps: 5 });
    await app.mouse.up();
    await expect.poll(previews).toEqual([true, false, true, false]);
    // Held with Enter, then the window loses focus (as with Cmd+Tab): the name blurs.
    await kick.focus();
    await app.keyboard.down("Enter");
    await expect.poll(previews).toEqual([true, false, true, false, true]);
    await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect.poll(previews).toEqual([true, false, true, false, true, false]);
    await app.keyboard.up("Enter");
    expect(await previews()).toEqual([true, false, true, false, true, false]);
  });
});

test.describe("unsaved changes on close (check 7, the UI's part)", () => {
  test.use({ seed: kitSeed });

  test("Quit inside the key pause saves the adjustment on a clean project", async ({ app, mock }) => {
    const bpm = app.getByRole("textbox", { name: "BPM", exact: true });
    const path = "/qa/projects/First tempo.grooviq";
    await mock.eval(`m => m.queueDialog(${JSON.stringify(path)})`);
    await bpm.focus();
    await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
    await app.keyboard.down("ArrowUp");
    try {
      await app.keyboard.down("ArrowUp");
      await expect(bpm).toHaveValue("122.00");
      expect((await mock.view()).dirty).toBe(false);
      expect(await mock.eval("m => m.requestClose()")).toBe(true);
    } finally {
      await app.keyboard.up("ArrowUp");
      await app.clock.resume();
    }
    await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    expect(await mock.eval(`m => m.file(${JSON.stringify(path)}).project.bpm`)).toBe(122);
  });

  for (const action of ["Save", "Quit"]) {
    test(`${action} takes a typed pattern length without waiting for blur`, async ({ app, mock }) => {
      await mock.eval('m => m.queueDialog("/qa/projects/Length.grooviq")');
      await app.getByRole("spinbutton", { name: "Pattern length" }).fill("32");
      expect((await mock.view()).dirty).toBe(false);
      if (action === "Quit") {
        expect(await mock.eval("m => m.requestClose()")).toBe(true);
        await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
      } else {
        await app.keyboard.press("ControlOrMeta+s");
      }
      await expect.poll(() => mock.eval('m => m.file("/qa/projects/Length.grooviq")?.project.pattern.steps')).toBe(32);
      expect(await mock.calls("project_edit")).toHaveLength(1);
    });
  }

  test("Close during a held Save still offers a way out", async ({ app, mock }) => {
    await mock.eval('m => { m.queueDialog("/qa/projects/Waiting.grooviq"); m.holdCommand("project_save_as"); }');
    try {
      await app.keyboard.press("ControlOrMeta+s");
      await expect.poll(() => mock.calls("project_save_as")).toHaveLength(1);
      expect(await mock.eval("m => m.requestClose()")).toBe(true);
      await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Don't save" }).click();
      await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    } finally {
      await mock.eval('m => m.releaseCommand("project_save_as")');
    }
  });

  test("Close offers Don't save after two seconds even if the first edit never answers", async ({ app, mock }) => {
    await mock.eval('m => m.holdCommand("project_edit")');
    try {
      await clickCell(app, 0, 3);
      await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
      expect((await mock.view()).dirty).toBe(false);
      await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
      await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
      expect(await mock.eval("m => m.requestClose()")).toBe(true);
      const prompt = app.getByRole("dialog", { name: "Save changes?" });
      await app.clock.fastForward(1999);
      await expect(prompt).toHaveCount(0);
      await app.clock.fastForward(1);
      await app.clock.resume();
      await prompt.getByRole("button", { name: "Don't save" }).click();
      await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    } finally {
      await mock.eval('m => m.releaseCommand("project_edit")');
    }
  });

  test("Quit saves a first tempo typed without leaving the field", async ({ app, mock }) => {
    const bpm = app.getByRole("textbox", { name: "BPM", exact: true });
    await mock.eval('m => m.queueDialog("/qa/projects/Typed.grooviq")');
    await bpm.fill("146.5");
    expect((await mock.view()).dirty).toBe(false);
    expect(await mock.eval("m => m.requestClose()")).toBe(true);
    await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    expect(await mock.eval('m => m.file("/qa/projects/Typed.grooviq").project.bpm')).toBe(146.5);
  });

  test("Quit settles an unchanged wheel preview without asking to save", async ({ app, mock }) => {
    const bpm = app.getByRole("textbox", { name: "BPM", exact: true });
    await bpm.dispatchEvent("wheel", { deltaY: -40 });
    await expect(bpm).toHaveValue("121.00");
    await bpm.dispatchEvent("wheel", { deltaY: 40 });
    await expect(bpm).toHaveValue("120.00");
    expect(await mock.eval("m => m.requestClose()")).toBe(true);
    await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    expect(await mock.calls("project_edit")).toHaveLength(0);
    await expect(app.getByRole("dialog", { name: "Save changes?" })).toHaveCount(0);
  });

  test("Close waits for a step queued behind a slow sample load", async ({ app, mock }) => {
    const path = "/qa/projects/First step.grooviq";
    await mock.eval(`m => { m.queueDialog(${JSON.stringify(path)}); m.holdCommand("channel_add"); m.drag(["/qa/sounds/Hat.wav"], true); }`);
    try {
      await expect.poll(() => mock.calls("channel_add")).toHaveLength(1);
      await clickCell(app, 0, 3);
      expect(await mock.calls("project_edit")).toHaveLength(0);
      expect((await mock.view()).dirty).toBe(false);
      expect(await mock.eval("m => m.requestClose()")).toBe(true);
      expect(await mock.eval("m => m.state.exitCount")).toBe(0);
    } finally {
      await mock.eval('m => m.releaseCommand("channel_add")');
    }
    await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => mock.eval("m => m.state.exitCount")).toBe(1);
    expect(await mock.eval(`m => m.file(${JSON.stringify(path)}).project.pattern.notes`))
      .toContainEqual(expect.objectContaining({ channel: 1, tick: 720 }));
  });

  test("Cancel keeps the app open", async ({ app, mock }, info) => {
    await makeDirty(mock, app);
    expect(await mock.eval<boolean>("(m) => m.requestClose()")).toBe(true);
    const dialog = app.getByRole("dialog", { name: "Save changes?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Save the changes to "QA beat" before closing Grooviq?');
    for (const name of ["Save", "Don't save", "Cancel"]) await expect(dialog.getByRole("button", { name, exact: true })).toBeVisible();
    await info.attach("dialog-aria", { body: await dialog.ariaSnapshot(), contentType: "text/yaml" });
    await app.screenshot({ path: info.outputPath("save-changes.png") });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    expect(await mock.eval<number>("(m) => m.state.exitCount")).toBe(0);
  });

  test("Escape is Cancel", async ({ app, mock }, info) => {
    const { journal, installationError } = await observeEscape(app).then(
      journal => ({ journal, installationError: undefined }),
      (error: unknown) => ({ journal: undefined, installationError: error }),
    );
    let failed = false;
    try {
      await makeDirty(mock, app);
      await mock.eval("(m) => m.requestClose()");
      await expect(app.getByRole("dialog", { name: "Save changes?" })).toBeVisible();
      await app.keyboard.press("Escape");
      await expect(app.getByRole("dialog", { name: "Save changes?" })).toBeHidden();
      expect(await mock.eval<number>("(m) => m.state.exitCount")).toBe(0);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        const evidence = await journal?.evaluate((finish, collect) => finish(collect), failed)
          .catch((error: unknown) => ({ collectionError: String(error).slice(0, 500) }));
        if (failed) {
          const body = JSON.stringify(evidence ?? { installationError: String(installationError).slice(0, 500) });
          try {
            await info.attach("escape-journal", { body, contentType: "application/json" });
          } catch {
            console.log("ESCAPE_JOURNAL " + body);
          }
        }
      } catch {
        // Diagnostic failures must preserve the test's result.
      } finally {
        await journal?.dispose().catch(() => {});
      }
    }
  });

  test("Don't save quits without saving", async ({ app, mock }) => {
    await makeDirty(mock, app);
    await mock.eval("(m) => m.requestClose()");
    await app.getByRole("button", { name: "Don't save" }).click();
    await expect.poll(() => mock.eval<number>("(m) => m.state.exitCount")).toBe(1);
    expect(await mock.calls("project_save_as")).toEqual([]);
  });

  test("Space immediately after the close prompt opens goes to Save, not Mute", async ({ app, mock }) => {
    await mock.eval("(m) => m.queueDialog(null)");
    await makeDirty(mock, app);
    await mock.eval("(m) => m.requestClose()");
    const dialog = app.getByRole("dialog", { name: "Save changes?" });
    await expect(dialog).toBeVisible();
    await app.keyboard.down("Space");
    try {
      await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeFocused();
    } finally {
      await app.keyboard.up("Space");
    }
    await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);
    expect((await mock.view()).channels[0].mute).toBe(true);
    expect(await mock.calls("transport_play")).toHaveLength(0);
    expect(await mock.eval<number>("(m) => m.state.exitCount")).toBe(0);
  });

  test("native closure dismisses the optional prompt through Cancel", async ({ app, mock }) => {
    await makeDirty(mock, app);
    await mock.eval("(m) => m.requestClose()");
    const dialog = app.getByRole("dialog", { name: "Save changes?" });
    await dialog.evaluate((node: HTMLDialogElement) => node.close());
    await expect(app.locator("dialog.modal")).toHaveCount(0);
    expect(await mock.eval<number>("(m) => m.state.exitCount")).toBe(0);
  });

  test("closing the top prompt leaves the project inert until the last modal closes", async ({ app, mock }) => {
    await makeDirty(mock, app);
    const mute = app.locator('button[aria-label="Mute Kick"]');
    await mute.focus();
    const bounds = await mute.boundingBox();
    if (!bounds) throw new Error("Mute Kick is outside the viewport");
    await app.keyboard.press("ControlOrMeta+r");
    const exportDialog = app.getByRole("dialog", { name: "Export WAV" });
    const exportButton = exportDialog.getByRole("button", { name: "Export…", exact: true });
    await expect(exportButton).toBeFocused();

    await mock.eval("(m) => m.requestClose()");
    const confirm = app.getByRole("dialog", { name: "Save changes?" });
    await expect(confirm.getByRole("button", { name: "Save", exact: true })).toBeFocused();
    await app.keyboard.press("Shift+Tab");
    await expect(confirm.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await app.keyboard.press("Tab");
    await expect(confirm.getByRole("button", { name: "Save", exact: true })).toBeFocused();
    await app.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    await expect(exportButton).toBeFocused();

    await app.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    expect((await mock.view()).channels[0].mute).toBe(true);
    await mute.evaluate((button: HTMLButtonElement) => button.focus());
    await expect(mute).not.toBeFocused();
    await expect(exportDialog).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(exportDialog).toBeHidden();
    await expect(mute).toBeFocused();
  });

  test("Save asks where for an untitled project, saves, then quits", async ({ app, mock }) => {
    await makeDirty(mock, app);
    await mock.eval("(m) => m.queueDialog('/qa/projects/Closing')");
    await mock.eval("(m) => m.requestClose()");
    await app.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => mock.eval<number>("(m) => m.state.exitCount")).toBe(1);
    expect((await mock.view()).path).toBe("/qa/projects/Closing.grooviq");
    expect((await mock.view()).dirty).toBe(false);
  });

  test("Save cancelled at the file prompt does not quit", async ({ app, mock }) => {
    await makeDirty(mock, app);
    await mock.eval("(m) => m.queueDialog(null)");
    await mock.eval("(m) => m.requestClose()");
    await app.getByRole("button", { name: "Save", exact: true }).click();
    await app.waitForTimeout(300);
    expect(await mock.eval<number>("(m) => m.state.exitCount")).toBe(0);
  });
});

test.describe("recovery (check 8, the UI's part)", () => {
  test.use({
    seed: {
      ...kitSeed,
      recovery: { savedAt: 1_794_860_000, original: "/qa/projects/Beat.grooviq", project: project(KIT, { 1: [0, 4], 2: [8] }) },
    },
  });

  test("Escape from body focus leaves mandatory Restore modal and Mute inert", async ({ app, mock }) => {
    const dialog = app.getByRole("dialog", { name: "Restore your project?" });
    await expect(dialog).toBeVisible();
    await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(await app.evaluate(() => document.activeElement === document.body)).toBe(true);

    await app.keyboard.press("Escape");
    await app.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((node) => node.matches(":modal"))).toBe(true);

    const mute = app.locator('button[aria-label="Mute Kick"]');
    const bounds = await mute.boundingBox();
    if (!bounds) throw new Error("Mute Kick is outside the viewport");
    const before = (await mock.view()).channels[0].mute;
    await app.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    expect((await mock.view()).channels[0].mute).toBe(before);
  });

  test("native closure reopens and focuses mandatory Restore", async ({ app }) => {
    const dialog = app.getByRole("dialog", { name: "Restore your project?" });
    await dialog.evaluate((node: HTMLDialogElement) => node.close());
    await expect(dialog.getByRole("button", { name: "Restore", exact: true })).toBeFocused();
    expect(await dialog.evaluate((node) => node.matches(":modal"))).toBe(true);
  });

  test("Restore opens the autosave unsaved; Save writes the original file", async ({ app, mock }, info) => {
    const dialog = app.getByRole("dialog", { name: "Restore your project?" });
    await expect(dialog).toBeVisible();
    await app.screenshot({ path: info.outputPath("restore.png") });
    await app.keyboard.press("Escape");
    await app.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    // Keyboard path: Restore has focus, and Space presses it rather than starting playback.
    await expect(dialog.getByRole("button", { name: "Restore" })).toBeFocused();
    await app.keyboard.press("Space");
    await expect(dialog).toBeHidden();
    expect(await mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(false);
    await expect.poll(() => mock.view().then((v) => [v.path, v.dirty])).toEqual(["/qa/projects/Beat.grooviq", true]);
    await expect(app).toHaveTitle("• Beat — Grooviq");
    await app.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => mock.view().then((v) => v.dirty)).toBe(false);
    expect(await mock.calls("project_save")).toHaveLength(1);
    expect(await mock.calls("plugin:dialog|save")).toEqual([]);
    expect(await mock.eval<boolean>("(m) => m.files.get('/qa/projects/Beat.grooviq')?.kind === 'project'")).toBe(true);
  });

  test("backing out of deletion leaves the autosave available to Restore", async ({ app, mock }, info) => {
    const discard = app.getByRole("button", { name: "Discard" });
    const restore = app.getByRole("button", { name: "Restore", exact: true });
    const cancel = app.getByRole("button", { name: "Cancel deletion" });
    await discard.click();
    expect(await mock.calls("recovery_discard")).toHaveLength(0);
    await expect(cancel).toBeFocused();
    await app.screenshot({ path: info.outputPath("confirm-discard.png") });
    await app.keyboard.press("Escape");
    await expect(restore).toBeFocused();
    await app.keyboard.press("Tab");
    await app.keyboard.press("Enter");
    await expect(cancel).toBeFocused();
    await app.keyboard.press("Enter");
    await expect(restore).toBeFocused();
    await discard.click();
    await app.getByRole("dialog").evaluate((node: HTMLDialogElement) => node.close());
    await expect(restore).toBeFocused();
    expect(await mock.calls("recovery_discard")).toHaveLength(0);
    await restore.click();
    await expect.poll(() => mock.view().then((v) => [v.path, v.dirty])).toEqual(["/qa/projects/Beat.grooviq", true]);
  });

  test("holding Enter on Discard cannot answer the next prompt", async ({ app, mock }) => {
    await app.getByRole("button", { name: "Discard" }).focus();
    await app.keyboard.down("Enter");
    const cancel = app.getByRole("button", { name: "Cancel deletion" });
    await expect(cancel).toBeFocused();
    for (let i = 0; i < 3; i++) await app.keyboard.down("Enter");
    await app.keyboard.up("Enter");
    await expect(cancel).toBeFocused();
    expect(await mock.calls("recovery_restore")).toHaveLength(0);
    expect(await mock.calls("recovery_discard")).toHaveLength(0);
    await app.keyboard.press("Enter");
    await expect(app.getByRole("button", { name: "Restore", exact: true })).toBeFocused();
  });

  test("a second click at Discard cannot delete the autosave", async ({ app, mock }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    await app.getByRole("button", { name: "Discard" }).dblclick();
    await expect(app.getByRole("dialog")).toBeVisible();
    expect(await mock.calls("recovery_discard")).toHaveLength(0);
    expect(await mock.calls("recovery_restore")).toHaveLength(0);
  });

  test("only explicit confirmation deletes the autosave", async ({ app, mock }) => {
    await app.getByRole("button", { name: "Discard" }).click();
    await app.getByRole("button", { name: "Delete autosave" }).click();
    await expect.poll(() => mock.calls("recovery_discard").then((c) => c.length)).toBe(1);
    await expect(app.getByRole("dialog")).toHaveCount(0);
    expect(await mock.calls("recovery_restore")).toHaveLength(0);
    expect((await mock.view()).path).toBeNull();
  });
});

test.describe("export (check 13)", () => {
  test.use({ seed: { ...kitSeed, exportMs: 1200 } });

  for (const [format, label] of [
    ["pcm24", "24-bit"],
    ["float32", "32-bit float"],
  ] as const) {
    test(`${label}: the bar moves and the result shows the peak`, async ({ app, mock }, info) => {
      await app.keyboard.press("ControlOrMeta+r");
      const dialog = app.getByRole("dialog", { name: "Export WAV" });
      await dialog.getByLabel(label).check();
      await mock.eval(`(m) => m.queueDialog('/qa/out/${format}')`);
      await dialog.getByRole("button", { name: "Export…" }).click();
      const bar = dialog.getByRole("progressbar", { name: "Export progress" });
      await expect.poll(async () => Number(await bar.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
      const first = Number(await bar.getAttribute("aria-valuenow"));
      await app.screenshot({ path: info.outputPath(`export-running-${format}.png`) });
      await expect.poll(async () => Number((await bar.getAttribute("aria-valuenow")) ?? 100)).toBeGreaterThan(first);
      await expect(dialog.getByRole("status")).toHaveText("Exported. Peak -3.2 dBFS.");
      await app.screenshot({ path: info.outputPath(`export-done-${format}.png`) });
      const sent = await mock.calls("project_export");
      expect(sent.map((c) => c.args.options)).toEqual([{ sampleRate: 48000, format, loops: 1 }]);
      expect(await mock.eval<boolean>(`(m) => m.files.has('/qa/out/${format}.wav')`)).toBe(true);
    });
  }

  test.describe("held export cancellation", () => {
    test.use({ seed: { ...kitSeed, holdExport: true } });

    test("Cancel over an existing file keeps that file", async ({ app, mock }) => {
      await app.keyboard.press("ControlOrMeta+r");
      const dialog = app.getByRole("dialog", { name: "Export WAV" });
      await mock.eval("(m) => m.files.set('/qa/out/beat.wav', { kind: 'sample', seconds: 9 })");
      await mock.eval("(m) => m.queueDialog('/qa/out/beat.wav')");
      await dialog.getByRole("button", { name: "Export…" }).click();
      await expect.poll(async () => Number(await dialog.getByRole("progressbar").getAttribute("aria-valuenow"))).toBeGreaterThan(0);
      await app.keyboard.press("Escape");
      await expect(dialog.getByRole("progressbar")).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel export" }).click();
      await expect.poll(() => mock.calls("project_export_cancel")).toHaveLength(1);
      await mock.eval("(m) => m.releaseExport()");
      await expect(dialog.getByRole("button", { name: "Export…" })).toBeVisible();
      expect(await mock.eval<number>("(m) => m.files.get('/qa/out/beat.wav')?.seconds")).toBe(9);
      expect(await mock.eval<string[]>("(m) => [...m.files.keys()].filter((k) => k.endsWith('.part'))")).toEqual([]);
    });

    test("Cancel leaves no file behind and goes back to the options", async ({ app, mock }) => {
      await app.keyboard.press("ControlOrMeta+r");
      const dialog = app.getByRole("dialog", { name: "Export WAV" });
      await mock.eval("(m) => m.queueDialog('/qa/out/cancelled.wav')");
      await dialog.getByRole("button", { name: "Export…" }).click();
      await expect.poll(async () => Number(await dialog.getByRole("progressbar").getAttribute("aria-valuenow"))).toBeGreaterThan(0);
      await dialog.getByRole("button", { name: "Cancel export" }).click();
      await expect.poll(() => mock.calls("project_export_cancel")).toHaveLength(1);
      await mock.eval("(m) => m.releaseExport()");
      await expect(dialog.getByRole("button", { name: "Export…" })).toBeVisible();
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      expect(await mock.eval<boolean>("(m) => m.files.has('/qa/out/cancelled.wav')")).toBe(false);
    });
  });
});

test.describe("a held Cmd+S (check 14, the UI's part)", () => {
  test.use({ seed: { ...kitSeed, files: { ...kitSeed.files, "/qa/projects/Held.grooviq": { kind: "project", project: project(KIT) } } } });

  test("Save works as soon as the first project view commits", async ({ app, mock }) => {
    await app.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (![...document.querySelectorAll("button[aria-haspopup='menu']")].some((button) => button.textContent?.includes("QA beat"))) return;
        observer.disconnect();
        const shell = (window as unknown as { __grooviqMock: { queueDialog: (path: string) => void } }).__grooviqMock;
        shell.queueDialog("/qa/projects/Early.grooviq");
        const mac = /^mac/i.test(navigator.platform) || /iphone|ipad/i.test(navigator.platform);
        // Mutation observers run after the commit's layout effects, before passive effects.
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: mac, ctrlKey: !mac, bubbles: true }));
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await app.reload();
    await expect.poll(() => mock.calls("project_save_as")).toHaveLength(1);
    await expect.poll(() => mock.view().then((view) => view.path)).toBe("/qa/projects/Early.grooviq");
  });

  test("saves once per press, not once per key repeat", async ({ app, mock }) => {
    await mock.eval("(m) => m.queueDialog('/qa/projects/Held.grooviq')");
    await app.keyboard.press("ControlOrMeta+o");
    await expect.poll(() => mock.view().then((v) => v.path)).toBe("/qa/projects/Held.grooviq");
    await makeDirty(mock, app);
    await app.keyboard.down("ControlOrMeta");
    for (let i = 0; i < 20; i++) {
      await app.keyboard.down("s");
      await app.waitForTimeout(100);
    }
    await app.keyboard.up("s");
    await app.keyboard.up("ControlOrMeta");
    await expect.poll(() => mock.view().then((v) => v.dirty)).toBe(false);
    expect(await mock.calls("project_save")).toHaveLength(1);
    expect(await mock.eval<number>("(m) => m.state.backups.get('/qa/projects/Held.grooviq')")).toBe(1);
  });
});
