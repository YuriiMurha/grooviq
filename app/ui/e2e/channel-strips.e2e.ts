import { expect, project, soundsFor, test, type Mock } from "./fixture";
import type { ProjectView } from "../src/api/project";
import type { MixerSnapshot } from "../src/api/mixer";

const routes = (mock: Mock) => mock.eval<ProjectView["channels"]>("m => m.view().channels");
const mixer = (mock: Mock) => mock.eval<MixerSnapshot["mixer"]>("m => m.state.project.mixer");

test.describe("fresh instrument routing", () => {
  test.use({ seed: { audioLog: [], project: project(["Old"]), files: soundsFor(["Old", "Kick"]) } });

  test("a duplicate shares the new strip and Undo restores its only owner", async ({ app, mock }) => {
    await mock.eval("m => m.drag(['/qa/sounds/Kick.wav'], true)");
    const kick = app.getByRole("button", { name: /^Kick Kick/ });
    await expect(kick).toBeVisible();
    const before = await mixer(mock);
    await kick.press("Shift+F10");
    await app.getByRole("menuitem", { name: "Duplicate channel" }).click();
    const copy = app.getByRole("button", { name: /^Kick copy / });
    await expect(copy).toBeVisible();
    const [, original, duplicate] = await routes(mock);
    expect(duplicate.mixerTrack).toBe(original.mixerTrack);
    expect(duplicate.mixerNumber).toBe(1);
    expect((await mixer(mock)).tracks).toEqual(before.tracks);
    await mock.emit("edit-history", false);
    await expect(copy).toHaveCount(0);
    expect(await mixer(mock)).toEqual(before);
  });

  test("drop and synth menu add separate strips in the same steps as their instruments", async ({ app, mock }) => {
    const notices = app.getByRole("status", { name: "Messages" }).getByRole("button");
    await mock.eval("m => m.drag(['/qa/sounds/Kick.wav'], true)");
    await expect(app.getByRole("button", { name: /^Kick / })).toBeVisible();
    const [old, kick] = await routes(mock);
    expect(old.mixerTrack).toBeUndefined();
    expect(kick.mixerTrack).toBeGreaterThan(0);
    expect(kick.mixerNumber).toBe(1);
    const first = await mixer(mock);
    expect(first.tracks.find(track => track.id === kick.mixerTrack)).toMatchObject({
      name: kick.name, color: kick.color, output: 0, pan: 0, level: { db: 0 },
    });
    await app.getByRole("button", { name: "+ Add channel" }).click();
    await app.getByRole("menuitem", { name: "Init", exact: true }).click();
    const synth = app.getByRole("button", { name: /^Init / });
    await expect(synth).toBeVisible();
    const [, , added] = await routes(mock);
    expect(added.mixerTrack).toBeGreaterThan(kick.mixerTrack!);
    expect(added.mixerNumber).toBe(2);
    const both = await mixer(mock);
    expect(both.sources).toEqual([kick, added].map(channel => ({
      source: { channel: channel.id }, destination: channel.mixerTrack,
    })));
    await mock.emit("edit-history", false);
    await expect(synth).toHaveCount(0);
    expect((await mixer(mock)).tracks).toEqual(first.tracks);
    expect((await mixer(mock)).sources).toEqual(first.sources);
    await mock.emit("edit-history", true);
    await expect(synth).toBeVisible();
    expect(await mixer(mock)).toEqual(both);
    await expect(notices).toHaveCount(0);
  });
});

test.describe("no strip IDs left", () => {
  test.use({ seed: { audioLog: [], files: soundsFor(["Kick"]), project: project([], {}, {
    mixer: {
      mode: "legacyDirect", nextTrackId: 0xffff_ffff, nextInsertId: 1, nextSendId: 1,
      tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
      sources: [], sends: [], sidechains: [],
    },
  }) } });

  test("the added channel plays to Master and only the original add raises a notice", async ({ app, mock }) => {
    const notices = app.getByRole("status", { name: "Messages" }).getByRole("button");
    await mock.eval("m => m.drag(['/qa/sounds/Kick.wav'], true)");
    const kick = app.getByRole("button", { name: /^Kick / });
    await expect(kick).toBeVisible();
    expect((await routes(mock))[0].mixerTrack).toBeUndefined();
    expect((await mixer(mock)).sources).toEqual([]);
    await expect(notices).toHaveCount(1);
    await notices.click();
    await mock.emit("edit-history", false);
    await expect(kick).toHaveCount(0);
    await mock.emit("edit-history", true);
    await expect(kick).toBeVisible();
    await expect(notices).toHaveCount(0);
  });
});
