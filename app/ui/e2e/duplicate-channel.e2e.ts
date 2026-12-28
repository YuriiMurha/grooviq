import { expect, project, soundsFor, test } from "./fixture";
import { nextFrame, sessionNotes, twoChannels } from "./rollHelpers";

const master = { id: 0, name: "Master", output: null, inserts: [], level: { db: 0 }, pan: 0, mute: false, solo: false };
const insert = { id: 1, device: "saturation", params: [0.2, 0.6], seed: "3", preset: null, bypass: false };
const bass = twoChannels([{ channel: 1, tick: 0, key: 48, length: 240, velocity: 0.8 }], { mixer: {
  mode: "routed", tracks: [master, { ...master, id: 3, name: "Bass bus", output: 0, inserts: [insert] }],
  sources: [{ source: { channel: 1 }, destination: 3 }], sends: [], sidechains: [],
  nextTrackId: 4, nextInsertId: 2, nextSendId: 1,
} });

test.describe("routed synth", () => {
  test.use({ seed: { project: bass, audioLog: [] } });

  test("keyboard duplication selects a fresh routed instrument, and Undo preserves the original and its inserts", async ({ app, mock }) => {
    const source = app.getByRole("button", { name: /^Bass Init/ });
    const copy = app.getByRole("button", { name: /^Bass copy Init/ });
    const mixer = () => mock.eval("m => m.state.project.mixer");
    const before = await mock.view();
    const beforeMix = await mixer();
    const beforeNotes = await sessionNotes(mock);
    expect(beforeNotes).toHaveLength(1);
    await source.press("Shift+F10");
    await expect(app.getByRole("menuitem", { name: "Duplicate channel" })).toBeFocused();
    await app.keyboard.press("Enter");
    await expect(copy).toBeFocused();
    await expect(copy).toBeInViewport({ ratio: 1 });
    const duplicated = await mock.view();
    const id = duplicated.channels.at(-1)!.id;
    expect(duplicated.channels).toHaveLength(before.channels.length + 1);
    expect(before.channels.some((ch) => ch.id === id)).toBe(false);
    await expect.poll(async () => (await mock.calls("channel_select")).at(-1)?.args.channel).toBe(id);
    expect(await sessionNotes(mock)).toEqual(beforeNotes);
    expect(await mixer()).toEqual({ ...bass.mixer, sources: [...bass.mixer!.sources, { source: { channel: id }, destination: 3 }] });
    await app.keyboard.press("ControlOrMeta+z");
    await expect(copy).toHaveCount(0);
    expect((await mock.view()).channels).toEqual(before.channels);
    expect(await sessionNotes(mock)).toEqual(beforeNotes);
    expect(await mixer()).toEqual(beforeMix);

    await mock.emit("edit-history", true);
    await expect(copy).toBeVisible();
    expect((await mock.view()).channels).toEqual(duplicated.channels);
    expect(await sessionNotes(mock)).toEqual(beforeNotes);
    expect(await mock.calls("channel_duplicate")).toHaveLength(1);
  });

  test("a slow duplicate selects the copy without taking focus from a tempo edit", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('channel_duplicate')");
    await app.getByRole("button", { name: /^Bass Init/ }).press("Shift+F10");
    await app.getByRole("menuitem", { name: "Duplicate channel" }).press("Enter");
    await expect.poll(() => mock.calls("channel_duplicate")).toHaveLength(1);
    const tempo = app.getByRole("textbox", { name: "BPM" });
    await tempo.focus();
    await mock.eval("m => m.releaseCommand('channel_duplicate')");
    const copy = app.getByRole("button", { name: /^Bass copy Init/ });
    await expect(copy).toBeInViewport({ ratio: 1 });
    const id = (await mock.view()).channels.at(-1)!.id;
    await expect.poll(async () => (await mock.calls("channel_select")).at(-1)?.args.channel).toBe(id);
    await expect(tempo).toBeFocused();
  });

  test("a refused duplicate leaves the source usable and can be retried", async ({ app, mock }) => {
    const before = await mock.view();
    await mock.eval("m => m.refuseNext('channel_duplicate', 'Engine busy')");
    const source = app.getByRole("button", { name: /^Bass Init/ });
    await source.click({ button: "right" });
    const action = app.getByRole("menuitem", { name: "Duplicate channel" });
    await action.click();
    await expect(app.getByRole("menu")).toHaveCount(0);
    await expect(source).toBeFocused();
    await expect(app.getByRole("status", { name: "Messages" }).getByRole("button", { name: "Dismiss" })).toHaveCount(1);
    expect((await mock.view()).channels).toEqual(before.channels);
    await source.press("Shift+F10");
    await action.click();
    await expect.poll(async () => (await mock.view()).channels.length).toBe(before.channels.length + 1);
  });
});

test.describe("long sampler rack", () => {
  const names = Array.from({ length: 32 }, (_, index) => "Drum " + index);
  const kit = project(names, { 1: [0, 4] });
  kit.channels[0].sampler = { gain: 0.45, pan: -0.5 };
  test.use({ seed: { project: kit, files: soundsFor(names) }, viewport: { width: 900, height: 560 } });

  test("a slow copy keeps a newer row selection and the rack scroll position", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('channel_duplicate')");
    await app.getByRole("button", { name: /^Drum 0 Drum/ }).press("Shift+F10");
    await app.getByRole("menuitem", { name: "Duplicate channel" }).press("Enter");
    await expect.poll(() => mock.calls("channel_duplicate")).toHaveLength(1);

    const other = app.getByRole("button", { name: /^Drum 1 Drum/ });
    await other.focus();
    const selected = async () => (await mock.calls("channel_select")).at(-1)?.args.channel;
    await expect.poll(selected).toBe(kit.channels[1].id);
    const top = await other.evaluate((button) => button.getBoundingClientRect().top);

    await mock.eval("m => m.releaseCommand('channel_duplicate')");
    const copy = app.getByRole("button", { name: /^Drum 0 copy / });
    await expect(copy).toBeAttached();
    await nextFrame(app);
    expect(await selected()).toBe(kit.channels[1].id);
    await expect(other).toBeFocused();
    expect(await other.evaluate((button) => button.getBoundingClientRect().top)).toBe(top);
    await expect(copy).not.toBeInViewport();
  });

  test("the copy scrolls into view without firing a preview or copying the hit", async ({ app, mock }) => {
    const before = await sessionNotes(mock);
    await app.getByRole("button", { name: /^Drum 0 Drum/ }).click({ button: "right" });
    await app.getByRole("menuitem", { name: "Duplicate channel" }).click();
    const copy = app.getByRole("button", { name: /^Drum 0 copy / });
    await expect(copy).toBeFocused();
    await expect(copy).toBeInViewport({ ratio: 1 });
    expect(await mock.eval("m => m.state.project.channels.at(-1)")).toMatchObject({
      sampler: kit.channels[0].sampler, sample: kit.channels[0].sample,
    });
    expect(await sessionNotes(mock)).toEqual(before);
    expect(await mock.calls("channel_preview")).toHaveLength(0);
  });
});
