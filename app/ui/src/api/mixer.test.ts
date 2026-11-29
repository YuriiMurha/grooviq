import { describe, expect, it } from "vitest";
import {
  decodeMixerEditReply, decodeMixerInsertReply, decodeMixerSnapshot, encodeMixerEdit,
  type MixerInsertDetail, type MixerSnapshot,
} from "./mixer";

const stamp = { generation: 4, revision: 12 };
const insert = {
  id: 8, device: "drum_shaper", params: [2, 6, 1, 1, 0.2, 0.8, -3],
  preset: "Snare Body", seed: "18446744073709551615", bypass: false,
};
const master = {
  id: 0, name: "Master", output: null, inserts: [insert],
  level: { db: 0 }, pan: 0, mute: false, solo: false,
};
const bus = { ...master, id: 2, name: "Bus", output: 0, inserts: [], level: "silence" as const };
const snapshot: MixerSnapshot = {
  ...stamp,
  mixer: {
    mode: "routed", tracks: [master, bus],
    sends: [{ id: 3, from: 2, to: 0, tap: "pre", gain: 4 }],
    sidechains: [{ from: 2, to: 8, tap: "post" }],
    sources: [{ source: { channel: 7 }, destination: 2 }],
    nextTrackId: 3, nextInsertId: 9, nextSendId: 4,
  },
  routeInputs: [{ track: 0, from: [2] }, { track: 2, from: [] }],
  sources: [
    { source: { channel: 7 }, name: "Synth", instrument: "synth" },
    { source: { audioTrack: 7 }, name: "Audio", instrument: null },
  ],
  effects: ["drum_shaper"],
  unsupported: { mute: "Unavailable", solo: "Unavailable", bypass: "Unavailable", detector: "Unavailable" },
};
const detail: MixerInsertDetail = {
  ...stamp, track: 0, insert: 8, effectId: "drum_shaper", active: true,
  params: [2, 6, 1, 1, 0.2, 0.8, -3], preset: "Snare Body", factoryPresets: ["Kick Punch", "Snare Body"],
};

describe("mixer wire", () => {
  it("keeps Rust controls and equal IDs in distinct source namespaces", () => {
    expect(decodeMixerSnapshot(snapshot)).toEqual(snapshot);
  });

  it("preserves unavailable route inputs through a snapshot and an authoritative refusal", () => {
    const state = { ...snapshot, routeInputs: null };
    expect(decodeMixerSnapshot(state).routeInputs).toBeNull();
    const reply = { status: "refused", state, changed: false, createdIds: [], message: "Mixer changed." };
    expect(decodeMixerEditReply(reply, stamp)).toEqual(reply);
  });

  it("requires canonical rows for the stamped tracks and only known predecessor IDs", () => {
    const [masterInputs, busInputs] = snapshot.routeInputs ?? [];
    const third = { ...bus, id: 8 };
    const state = { ...snapshot, mixer: { ...snapshot.mixer, tracks: [bus, third, master], nextTrackId: 9 } };
    const thirdInputs = { track: 8, from: [] };
    const valid = { ...state, routeInputs: [{ track: 0, from: [2, 8] }, busInputs, thirdInputs] };
    expect(decodeMixerSnapshot(valid)).toEqual(valid);
    for (const routeInputs of [
      undefined, {}, [], [masterInputs], [busInputs, masterInputs, thirdInputs],
      [masterInputs, busInputs, busInputs],
      [masterInputs, busInputs, { track: 9, from: [] }],
      [masterInputs, busInputs, { track: 2 ** 32, from: [] }],
      [masterInputs, busInputs, { track: 8, from: null }],
      [masterInputs, busInputs, { track: 8, from: ["2"] }],
      [masterInputs, busInputs, { track: 8, from: [2 ** 32] }],
      [masterInputs, busInputs, { track: 8, from: [0] }],
      [masterInputs, busInputs, { track: 8, from: [8] }],
      [masterInputs, busInputs, { track: 8, from: [9] }],
      [{ track: 0, from: [2, 2] }, busInputs, thirdInputs],
      [{ track: 0, from: [8, 2] }, busInputs, thirdInputs],
    ]) {
      expect(() => decodeMixerSnapshot({ ...state, routeInputs })).toThrow(/mixer snapshot/i);
    }
  });

  it("rejects malformed controls, seeds, and identities instead of normalizing them", () => {
    const mixerWith = (changes: object) => ({ ...snapshot, mixer: { ...snapshot.mixer, ...changes } });
    const trackWith = (changes: object) => mixerWith({ tracks: [{ ...master, ...changes }] });
    const slotWith = (changes: object) => trackWith({ inserts: [{ ...insert, ...changes }] });
    for (const malformed of [
      { ...snapshot, revision: Number.MAX_SAFE_INTEGER + 1 },
      trackWith({ id: 2 ** 32 }),
      trackWith({ level: -60 }),
      trackWith({ level: { db: null } }),
      slotWith({ id: 0 }),
      slotWith({ seed: Number(insert.seed) }),
      slotWith({ seed: "18446744073709551616" }),
      slotWith({ seed: "01" }),
      slotWith({ params: [1, null] }),
      mixerWith({ sends: [{ ...snapshot.mixer.sends[0], gain: 4.01 }] }),
      { ...snapshot, sources: [{ source: { channel: 7, audioTrack: 7 }, name: "Both", instrument: "synth" }] },
      { ...snapshot, sources: [{ source: { audioTrack: 7 }, name: "Audio", instrument: "sampler" }] },
    ]) {
      expect(() => decodeMixerSnapshot(malformed)).toThrow(/mixer snapshot/i);
    }
  });

  it("encodes one action with only the request stamp and preserves omitted fields", () => {
    expect(JSON.parse(encodeMixerEdit(snapshot, { kind: "setFader", track: 2, pan: -0.25 }))).toEqual({
      ...stamp, edit: { kind: "setFader", track: 2, pan: -0.25 },
    });
    expect(JSON.parse(encodeMixerEdit(stamp, {
      kind: "createTrack", name: "Audio bus", output: 0, source: { audioTrack: 7 },
    }))).toEqual({ ...stamp, edit: { kind: "createTrack", name: "Audio bus", output: 0, source: { audioTrack: 7 } } });

    const keepGain = { kind: "setSend", from: 2, send: 3, tap: "post", gain: null } as const;
    expect(JSON.parse(encodeMixerEdit(stamp, keepGain))).toEqual({ ...stamp, edit: keepGain });
  });

  it("encodes mixer switches and exact detector route identities", () => {
    const previous = { from: 2, tap: "pre" } as const;
    for (const edit of [
      { kind: "setTrackMute", track: 2, mute: true },
      { kind: "setTrackSolo", track: 0, solo: true },
      { kind: "setInsertBypass", track: 0, insert: 8, bypass: true },
      { kind: "setSidechain", track: 0, insert: 8, previous: null, from: 2 },
      { kind: "setSidechain", track: 0, insert: 8, previous, from: 3 },
      { kind: "setSidechain", track: 0, insert: 8, previous, from: null },
      { kind: "setSidechainMute", track: 0, insert: 8, from: 2, tap: "post", muted: true },
    ] as const) {
      expect(JSON.parse(encodeMixerEdit(stamp, edit))).toEqual({ ...stamp, edit });
    }

    expect(() => encodeMixerEdit(stamp, {
      kind: "setSidechain", track: 0, insert: 8, previous: null, from: null,
    })).toThrow(/invalid mixer edit/i);
    expect(() => encodeMixerEdit(stamp, {
      kind: "setSidechain", track: 0, insert: 8, previous: { from: 0, tap: "pre" }, from: 2,
    })).toThrow(/invalid mixer edit/i);
  });

  it("reads old active feeds and explicit mute while checking detector capabilities", () => {
    const feed = snapshot.mixer.sidechains[0];
    const state = {
      ...snapshot,
      effects: ["drum_shaper", "comp"],
      detectorEffects: ["comp"],
      unsupported: {},
      mixer: { ...snapshot.mixer, sidechains: [feed, { ...feed, tap: "pre", muted: true }] },
    };
    expect(decodeMixerSnapshot(state)).toEqual(state);
    expect(() => decodeMixerSnapshot({ ...state, detectorEffects: ["comp", "missing"] })).toThrow();
    expect(() => decodeMixerSnapshot({ ...state, detectorEffects: ["comp", "comp"] })).toThrow();
    expect(() => decodeMixerSnapshot({
      ...state, mixer: { ...state.mixer, sidechains: [{ ...feed, muted: "true" }] },
    })).toThrow();
  });

  it("rejects unsafe outbound identities, lossy JSON numbers, and oversized UTF-8 requests", () => {
    expect(() => encodeMixerEdit({ ...stamp, generation: -1 }, { kind: "setOutput", track: 2, output: 0 })).toThrow();
    expect(() => encodeMixerEdit(stamp, { kind: "setOutput", track: 2 ** 32, output: 0 })).toThrow();
    expect(() => encodeMixerEdit(stamp, { kind: "setSend", from: 2, send: 3, gain: NaN })).toThrow();
    expect(() => encodeMixerEdit(stamp, { kind: "setInsert", track: 0, insert: 8, params: [Infinity] })).toThrow();
    expect(() => encodeMixerEdit(stamp, { kind: "createTrack", name: "🎛".repeat(4200), output: 0 })).toThrow(/too large/i);
  });

  it("accepts a consecutive edit and a no-op, and rejects a miscorrelated success", () => {
    const changed = { status: "applied", state: { ...snapshot, revision: 13 }, changed: true, createdIds: [{ kind: "send", id: 3 }], message: null };
    const noOp = { ...changed, state: snapshot, changed: false, createdIds: [] };
    expect(decodeMixerEditReply(changed, stamp)).toEqual(changed);
    expect(decodeMixerEditReply(noOp, stamp)).toEqual(noOp);
    for (const state of [
      { ...snapshot, revision: 11 }, snapshot, { ...snapshot, revision: 14 },
      { ...snapshot, generation: 5, revision: 13 },
    ]) {
      expect(() => decodeMixerEditReply({ ...changed, state }, stamp)).toThrow(/mixer edit reply/i);
    }
    expect(() => decodeMixerEditReply({ ...noOp, createdIds: changed.createdIds }, stamp)).toThrow();
  });

  it("returns the replacement state supplied by either refusal", () => {
    const state = { ...snapshot, generation: 5, revision: 0 };
    const refused = { status: "refused", state, message: "The project was replaced." };
    const edit = { ...refused, changed: false, createdIds: [] };
    expect(decodeMixerEditReply(edit, stamp)).toEqual(edit);
    expect(decodeMixerInsertReply(refused, detail)).toEqual(refused);
    const newerRevision = { ...edit, state: { ...snapshot, revision: 15 } };
    expect(decodeMixerEditReply(newerRevision, stamp)).toEqual(newerRevision);
    expect(() => decodeMixerEditReply({ ...edit, changed: true }, stamp)).toThrow();
    expect(() => decodeMixerEditReply({ ...edit, createdIds: [{ kind: "track", id: 2 }] }, stamp)).toThrow();
    expect(() => decodeMixerEditReply({ ...edit, state: { ...state, generation: Infinity } }, stamp)).toThrow();
    expect(() => decodeMixerInsertReply({ ...refused, message: null }, detail)).toThrow();
  });

  it("accepts full insert detail only for the requested generation, revision, track, and slot", () => {
    expect(decodeMixerInsertReply({ status: "applied", detail }, detail)).toEqual({ status: "applied", detail });
    for (const changes of [
      { generation: 5 }, { revision: 11 }, { track: 2 }, { insert: 9 },
      { active: "true" }, { factoryPresets: [null] }, { params: [0, null] },
    ]) {
      expect(() => decodeMixerInsertReply({ status: "applied", detail: { ...detail, ...changes } }, detail)).toThrow(/mixer insert reply/i);
    }
  });
});
