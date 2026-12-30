import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrangementStamp } from "../api/arrangement";
import type { MixerEdit, MixerEditReply, MixerInsertReply, MixerInsertTarget, MixerSnapshot } from "../api/mixer";
import type { ProjectView } from "../api/project";
import { ProjectCommandQueue } from "../project/pending";
import { bindMixerSnapshot } from "./mixerBinding";
import { createMixerHost, mixerHostControls } from "./mixerHost";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const project = (generation = 1): ProjectView => ({
  generation, name: "Test", path: null, dirty: false, bpm: 120, timeSignature: { beats: 4, unit: 4 },
  channels: [], pattern: { id: 1, name: "Pattern 1", steps: 16, swing: 0, cells: {} }, autosavedAt: null, key: null,
  notesRevision: 1, recording: false, canUndo: false, canRedo: false,
  projectCanUndo: false, projectCanRedo: false, patternRevision: 0,
});

function mixer(revision = 1, generation = 1, slots = [1, 2]): MixerSnapshot {
  const controls = { pan: 0, level: { db: 0 }, mute: false, solo: false };
  return {
    generation, revision, effects: ["eq"], sources: [],
    unsupported: { mute: "Mute", solo: "Solo", bypass: "Bypass", detector: "Detector" },
    mixer: {
      mode: "routed",
      tracks: [
        { ...controls, id: 0, name: "Master", output: null, inserts: [] },
        { ...controls, id: 1, name: "Track", output: 0, inserts: slots.map((id) => ({
          id, device: "eq", params: [], preset: null, seed: "0", bypass: false,
        })) },
      ],
      sends: [], sidechains: [], sources: [], nextTrackId: 2, nextInsertId: 3, nextSendId: 1,
    },
    routeInputs: [{ track: 0, from: [1] }, { track: 1, from: [] }],
  };
}

const applied = (state: MixerSnapshot): MixerEditReply => ({
  status: "applied", state, changed: true, createdIds: [], message: null,
});
const detail = (target: MixerInsertTarget): MixerInsertReply => ({
  status: "applied", detail: { ...target, effectId: "eq", active: true, params: [1], preset: null, factoryPresets: ["Init"] },
});

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(() => { vi.unstubAllGlobals(); });

function setup(openingChannel?: number) {
  const reads: ReturnType<typeof deferred<MixerSnapshot>>[] = [];
  const details: { target: MixerInsertTarget; reply: ReturnType<typeof deferred<MixerInsertReply>> }[] = [];
  const edits: { stamp: ArrangementStamp; edit: MixerEdit; reply: ReturnType<typeof deferred<MixerEditReply>> }[] = [];
  const queue = new ProjectCommandQueue();
  const live = vi.fn<(target: unknown, value: number | null) => Promise<void>>().mockResolvedValue(undefined);
  let projectReads = 0;
  let shown = project();
  let replacements = 0;
  let transitioning = false;
  let replacing = false;
  const host = createMixerHost({
    openingChannel,
    stamp: () => ({ generation: shown.generation, replacements }),
    blocked: () => transitioning,
    replacing: () => replacing,
    readMixer: () => {
      const request = deferred<MixerSnapshot>();
      reads.push(request);
      return request.promise;
    },
    readInsert: (target) => {
      const reply = deferred<MixerInsertReply>();
      details.push({ target, reply });
      return reply.promise;
    },
    live,
    release: ({ generation, track, field }, value) => {
      const reply = deferred<MixerEditReply>();
      const stamp = { generation, revision: host.current().binding!.stamp.revision };
      const edit: MixerEdit = field === "pan"
        ? { kind: "setFader", track, pan: value }
        : { kind: "setFader", track, level: { db: value } };
      edits.push({ stamp, edit, reply });
      return reply.promise;
    },
    edit: (stamp, edit) => {
      const reply = deferred<MixerEditReply>();
      edits.push({ stamp, edit, reply });
      return reply.promise;
    },
    readProject: async () => {
      projectReads++;
      return { ...shown, dirty: true, projectCanUndo: true };
    },
    runFor: async (at, run) => {
      try {
        shown = await queue.enqueue(() => {
          if (transitioning || at.replacements !== replacements) throw new Error("stale");
          return run(at.generation);
        });
        host.observe(shown);
        return true;
      } catch { return false; }
    },
  });
  host.start();
  host.observe(shown);
  const strip = () => host.current().binding?.props.tracks[0];
  const seed = async (snapshot = mixer()) => { reads[0].resolve(snapshot); await tick(); };
  const replace = () => { host.retire(); replacements++; shown = project(2); host.observe(shown); };
  const transition = (replacement = false) => {
    host.invalidateGestures();
    transitioning = true;
    replacing = replacement;
    return () => { transitioning = false; replacing = false; };
  };
  const commit = (phase: "live" | "cancel" | "commit" = "commit") => host.command({
    type: "param", phase, value: 0.5, target: { kind: "pan", nodeId: strip()?.id ?? "missing" },
  });
  const open = (slot: number) => {
    const track = strip();
    if (!track) throw new Error("Mixer unavailable");
    return host.command({ type: "openInsert", nodeId: track.id, slotId: track.inserts[slot].id });
  };
  return { host, reads, edits, details, queue, live, seed, replace, transition, commit, open, strip, projectReads: () => projectReads, shown: () => shown };
}

async function tick() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("rack track requests", () => {
  const afterAdd = (revision = 2): MixerSnapshot => {
    const snapshot = mixer(revision);
    const tracks = snapshot.mixer.tracks;
    return { ...snapshot, routeInputs: null, mixer: { ...snapshot.mixer, nextTrackId: 10,
      tracks: [...tracks, ...[7, 9].map(id => ({ ...tracks[1], id, name: `Bus ${id}`, inserts: [] }))] } };
  };
  function selected(host: ReturnType<typeof createMixerHost>) {
    const { binding, selectedId } = host.current();
    return selectedId && binding?.resolveTrack(selectedId);
  }

  it("uses the current binding immediately and reads once for a newly assigned track", async () => {
    const { host, seed, reads } = setup();
    await seed();
    host.requestTrack({ generation: 1, track: 1 });
    expect(selected(host)).toBe(1);
    host.requestTrack({ generation: 1 });
    expect(selected(host)).toBe(0);
    expect(reads).toHaveLength(1);
    host.requestTrack({ generation: 1, track: 7 });
    expect(reads).toHaveLength(2);
    reads[1].resolve(afterAdd());
    await tick();
    expect(selected(host)).toBe(7);
    expect(reads).toHaveLength(2);
  });

  for (const result of ["unchanged", "changed", "failed"]) {
    it(`drops an absent destination even if a later read restores it (first read ${result})`, async () => {
      const { host, seed, reads } = setup();
      await seed();
      host.requestTrack({ generation: 1, track: 9 });
      if (result === "failed") reads[1].reject(new Error("Mixer unavailable"));
      else reads[1].resolve(mixer(result === "unchanged" ? 1 : 2));
      await tick();
      expect(selected(host)).toBe(0);
      const later = host.refresh();
      reads[2].resolve(afterAdd(3));
      await later;
      expect(host.current().binding?.props.tracks).toHaveLength(3);
      expect(selected(host)).toBe(0);
    });
  }

  it("waits for a read started after the click even when an older read already contains the track", async () => {
    const { host, seed, reads } = setup();
    await seed();
    const earlier = host.refresh();
    host.requestTrack({ generation: 1, track: 7 });
    reads[1].resolve(afterAdd());
    await earlier;
    expect(selected(host)).toBe(0);
    expect(reads).toHaveLength(3);
    reads[2].resolve(afterAdd(3));
    await tick();
    expect(selected(host)).toBe(7);
  });

  it("coalesces reads for two unknown destinations and selects only the last click", async () => {
    const { host, seed, reads } = setup();
    await seed();
    host.requestTrack({ generation: 1, track: 7 });
    host.requestTrack({ generation: 1, track: 9 });
    reads[1].resolve(afterAdd());
    await tick();
    expect(selected(host)).toBe(0);
    reads[2].resolve(afterAdd(3));
    await tick();
    expect(selected(host)).toBe(9);
    expect(reads).toHaveLength(3);
  });

  for (const source of ["rack", "mixer"]) {
    it(`keeps a later ${source} selection when a pending destination arrives`, async () => {
      const { host, seed, reads, strip } = setup();
      await seed();
      host.requestTrack({ generation: 1, track: 7 });
      if (source === "rack") host.requestTrack({ generation: 1, track: 1 });
      else host.command({ type: "select", nodeId: strip()!.id });
      expect(selected(host)).toBe(1);
      reads[1].resolve(afterAdd());
      await tick();
      expect(selected(host)).toBe(1);
      expect(reads).toHaveLength(2);
    });
  }

  it("follows a rack click while Save or a pattern change blocks edits", async () => {
    const { host, seed, reads, transition, edits, projectReads } = setup();
    await seed();
    const finish = transition();
    host.requestTrack({ generation: 1, track: 1 });
    expect(selected(host)).toBe(1);
    host.requestTrack({ generation: 1, track: 7 });
    reads[1].resolve(afterAdd());
    await tick();
    expect(selected(host)).toBe(7);
    expect(edits).toHaveLength(0);
    expect(projectReads()).toBe(0);
    finish();
  });

  it("ignores requests from a different project or during replacement", async () => {
    const { host, seed, reads, transition } = setup();
    await seed();
    host.requestTrack({ generation: 2, track: 1 });
    expect(selected(host)).toBe(0);
    const finish = transition(true);
    host.requestTrack({ generation: 1, track: 1 });
    expect(selected(host)).toBe(0);
    finish();
    expect(reads).toHaveLength(1);
  });

  it("cancels the request when the user clicks the already selected strip", async () => {
    const { host, seed, reads, strip } = setup();
    await seed();
    const nodeId = strip()!.id;
    host.command({ type: "select", nodeId });
    host.requestTrack({ generation: 1, track: 7 });
    host.command({ type: "select", nodeId });
    reads[1].resolve(afterAdd());
    await tick();
    expect(selected(host)).toBe(1);
  });

  it("keeps an insert opened after the request when the destination arrives", async () => {
    const { host, seed, reads, open, details } = setup();
    await seed();
    host.requestTrack({ generation: 1, track: 7 });
    open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    reads[1].resolve(afterAdd());
    await tick();
    details[1].reply.resolve(detail(details[1].target));
    await tick();
    expect(selected(host)).toBe(1);
    expect(host.current().insert?.detail).toMatchObject({ track: 1, insert: 1, revision: 2 });
  });

  it("uses the current binding if a newer edit overtakes the requested read", async () => {
    const { host, seed, reads, edits, commit } = setup();
    await seed();
    host.requestTrack({ generation: 1, track: 7 });
    const writing = commit();
    await tick();
    edits[0].reply.resolve(applied(afterAdd(3)));
    expect(await writing).toBe(true);
    reads[1].resolve(mixer(2));
    await tick();
    expect(host.current().binding?.stamp.revision).toBe(3);
    expect(selected(host)).toBe(7);
  });

  it("retires the request even if a failed Open returns to the same project", async () => {
    const { host, seed, reads, shown } = setup();
    await seed();
    host.requestTrack({ generation: 1, track: 9 });
    host.retire();
    host.observe(shown());
    reads[2].resolve(afterAdd());
    reads[1].resolve(afterAdd(3));
    await tick();
    expect(selected(host)).toBe(0);
    expect(host.current().binding?.stamp.revision).toBe(2);
  });
});

describe("mixer host ordering", () => {
  it("opens on the instrument route and keeps a later mixer selection through refresh", async () => {
    const { host, seed, reads } = setup(5);
    const state = mixer();
    const routed: MixerSnapshot = { ...state, mixer: { ...state.mixer,
      sources: [{ source: { channel: 5 }, destination: 1 }] } };
    await seed(routed);
    const binding = host.current().binding!;
    expect(host.current().selectedId).toBe(binding.props.tracks[0].id);
    host.command({ type: "select", nodeId: binding.props.master.id });
    const next = host.refresh();
    reads[1].resolve({ ...routed, revision: 2 });
    await next;
    expect(host.current().selectedId).toBe(binding.props.master.id);
  });

  it("a row with no mixer assignment opens Master even when an audio track shares its number", async () => {
    const { host, seed } = setup(5);
    const state = mixer();
    await seed({ ...state, mixer: { ...state.mixer, sources: [{ source: { audioTrack: 5 }, destination: 1 }] } });
    expect(host.current().selectedId).toBe(host.current().binding!.props.master.id);
  });

  it("assigns one namespaced source through the project lane and uses authoritative routes", async () => {
    const { host, edits, reads, seed, replace } = setup();
    const snapshot: MixerSnapshot = {
      ...mixer(),
      sources: [
        { source: { channel: 5 }, name: "Keys", instrument: "synth" },
        { source: { audioTrack: 5 }, name: "Keys", instrument: null },
      ],
    };
    await seed(snapshot);
    const binding = host.current().binding;
    if (!binding) throw new Error("Missing mixer");
    const [channel, audio] = binding.routing.sources;
    const [master, track] = binding.routing.destinations;
    expect(channel.id).not.toBe(audio.id);
    expect(channel.destinationId).toBe(master.id);
    expect(audio.destinationId).toBe(master.id);

    const assigned = host.assignSource(binding, audio.id, track.id);
    await tick();
    expect(edits[0]).toMatchObject({ stamp: { generation: 1, revision: 1 }, edit: {
      kind: "assignSource", source: { audioTrack: 5 }, destination: 1,
    } });
    edits[0].reply.resolve(applied({
      ...snapshot, revision: 2, mixer: { ...snapshot.mixer, sources: [{ source: { audioTrack: 5 }, destination: 1 }] },
    }));
    expect(await assigned).toBe(true);
    expect(host.current().binding?.routing.sources.map(({ destinationId }) => destinationId)).toEqual([master.id, track.id]);
    expect(await host.assignSource(binding, channel.id, track.id)).toBe(false);

    replace();
    reads[1].resolve({ ...snapshot, generation: 2 });
    await tick();
    const current = host.current().binding;
    if (!current) throw new Error("Missing replacement mixer");
    expect(await host.assignSource(current, channel.id, current.routing.destinations[1].id)).toBe(false);
    expect(await host.assignSource(current, current.routing.sources[0].id, track.id)).toBe(false);
    expect(edits).toHaveLength(1);
  });

  it("creates a track from a Master-only snapshot after the shared lane is free", async () => {
    const { host, edits, queue, seed, shown } = setup();
    const snapshot = mixer();
    await seed({ ...snapshot, mixer: {
      ...snapshot.mixer, mode: "legacyDirect", tracks: [snapshot.mixer.tracks[0]], nextTrackId: 1,
    }, routeInputs: [{ track: 0, from: [] }] });
    const binding = host.current().binding;
    if (!binding) throw new Error("Missing mixer");
    expect(binding.routing.sources).toEqual([]);
    expect(binding.routing.destinations).toEqual([{ id: binding.props.master.id, name: "Master" }]);

    const hold = deferred<void>();
    void queue.enqueue(() => hold.promise, false);
    const created = host.addTrack(binding);
    expect(host.current().pending).toBe(true);
    await tick();
    expect(edits).toHaveLength(0);
    hold.resolve();
    await tick();
    await tick();
    expect(edits[0]).toMatchObject({ stamp: { generation: 1, revision: 1 }, edit: {
      kind: "createTrack", name: "Track 1", output: 0,
    } });
    edits[0].reply.resolve(applied({ ...snapshot, revision: 2 }));
    expect(await created).toBe(true);
    expect(shown()).toMatchObject({ dirty: true, projectCanUndo: true });
    expect(host.current().binding?.routing.destinations).toHaveLength(2);
  });

  it("rejects a held read after a newer edit and skips its own ProjectView notification", async () => {
    const { host, seed, reads, edits, commit, projectReads, shown } = setup();
    await seed();
    const stale = host.refresh();
    const result = commit();
    await tick();
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await result).toBe(true);
    reads[1].resolve(mixer(1));
    await stale;
    expect(host.current().binding?.stamp.revision).toBe(2);
    expect(host.current().pending).toBe(false);
    expect(projectReads()).toBe(1);
    expect(shown()).toMatchObject({ dirty: true, projectCanUndo: true });
    expect(reads).toHaveLength(2);
  });

  it("retires queued work and late reads across replacement with reused numeric IDs", async () => {
    const { host, reads, edits, queue, seed, replace, commit, strip } = setup();
    await seed();
    const oldId = strip()?.id ?? "missing";
    const holdLane = deferred<void>();
    void queue.enqueue(() => holdLane.promise, false);
    const stale = host.refresh();
    const settled = commit();
    replace();
    reads[2].resolve(mixer(1, 2));
    holdLane.resolve();
    reads[1].resolve(mixer(7));
    await stale;
    expect(await settled).toBe(false);
    expect(edits).toHaveLength(0);
    expect(strip()?.id).not.toBe(oldId);
    expect(host.current().binding?.stamp).toEqual({ generation: 2, revision: 1 });
  });

  it("drops an in-flight edit response when the replacement is already authoritative", async () => {
    const { host, reads, edits, seed, replace, commit } = setup();
    await seed();
    const old = commit();
    await tick();
    replace();
    reads[1].resolve(mixer(1, 2));
    await tick();
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await old).toBe(false);
    expect(host.current().binding?.stamp).toEqual({ generation: 2, revision: 1 });
    expect(host.current().pending).toBe(false);
  });

  it("drops an intent at the front of the shared lane when a rival revision landed", async () => {
    const { host, reads, edits, queue, seed } = setup();
    await seed();
    const holdLane = deferred<void>();
    void queue.enqueue(() => holdLane.promise, false);
    const settled = host.addTrack(host.current().binding!);
    const refresh = host.refresh();
    reads[1].resolve(mixer(2));
    await refresh;
    holdLane.resolve();
    expect(await settled).toBe(false);
    expect(edits).toHaveLength(0);
    expect(host.current().pending).toBe(false);
  });

  it("lets an already-entered edit publish while a Save waits and fences held gestures", async () => {
    const { host, seed, edits, commit, transition } = setup();
    await seed();
    const settled = commit();
    await tick();
    const finish = transition();
    void commit("live");
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await settled).toBe(true);
    expect(host.current().binding?.stamp.revision).toBe(2);
    finish();
    const stale = commit();
    await tick();
    expect(edits).toHaveLength(1);
    await stale;
  });

  it("coalesces external ProjectView notifications into one trailing read", async () => {
    const { host, reads } = setup();
    host.observe({ ...project(), dirty: true });
    host.observe({ ...project(), projectCanUndo: true });
    expect(reads).toHaveLength(1);
    reads[0].resolve(mixer());
    await tick();
    expect(reads).toHaveLength(2);
    expect(host.current().binding).toBeNull();
    reads[1].resolve(mixer(3));
    await tick();
    expect(host.current().binding?.stamp.revision).toBe(3);
    expect(reads).toHaveLength(2);
  });

  it("keeps Mute behind a delayed release and uses the resulting mixer revision", async () => {
    const { host, seed, edits, commit, strip } = setup();
    await seed({ ...mixer(), unsupported: {} });
    const released = commit();
    const muted = host.command({ type: "mute", nodeId: strip()!.id, on: true });
    await tick();
    expect(edits).toHaveLength(1);
    edits[0].reply.resolve(applied({ ...mixer(2), unsupported: {} }));
    expect(await released).toBe(true);
    await tick();
    expect(edits[1]).toMatchObject({
      stamp: { generation: 1, revision: 2 },
      edit: { kind: "setTrackMute", track: 1, mute: true },
    });
    edits[1].reply.resolve(applied(mixer(3)));
    expect(await muted).toBe(true);
  });

  it("releases a held field at the current revision while a history read is pending", async () => {
    const { host, seed, commit, edits, reads } = setup();
    await seed();
    void commit("live");
    host.observe({ ...project(), projectCanRedo: true });
    const released = commit();
    await tick();
    expect(edits[0].edit).toEqual({ kind: "setFader", track: 1, pan: 0.5 });
    edits[0].reply.resolve(applied(mixer(4)));
    expect(await released).toBe(true);
    reads[1].resolve(mixer(3));
    await tick();
    expect(host.current().binding?.stamp.revision).toBe(4);
  });

  it("surfaces a scoped release refusal without locking other strips", async () => {
    const { host, seed, edits, commit, strip, projectReads } = setup();
    await seed();
    const settled = commit();
    await tick();
    expect(host.current().pending).toBe(false);
    edits[0].reply.resolve({ status: "refused", state: mixer(4), changed: false, createdIds: [], message: "Route refused" });
    expect(await settled).toBe(false);
    expect(host.current()).toMatchObject({
      pending: false, error: { nodeId: strip()?.id, message: "The pan didn't change. Try again." },
      binding: { stamp: { generation: 1, revision: 4 } },
    });
    expect(projectReads()).toBe(1);
  });

  it("correlates detail with the latest open slot and drops a reply after removal", async () => {
    const { host, seed, details, reads, open } = setup();
    await seed();
    void open(0);
    void open(1);
    details[1].reply.resolve(detail(details[1].target));
    await tick();
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    expect(host.current().insert?.detail?.insert).toBe(2);
    void open(0);
    const refresh = host.refresh();
    reads[1].resolve(mixer(2, 1, [2]));
    await refresh;
    details[2].reply.resolve(detail(details[2].target));
    await tick();
    expect(host.current().insert).toBeNull();
  });

  it("keeps the same insert visible on revalidation but only writes its checked bank", async () => {
    const { host, seed, details, edits, reads, open, projectReads } = setup();
    await seed();
    void open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    const original = host.current().insert!;

    const refresh = host.refresh();
    reads[1].resolve(mixer(2));
    await refresh;
    const revalidating = host.current().insert!;
    expect(revalidating.detail).toBe(original.detail);
    const change = { kind: "setInsert", params: [3] } as const;
    expect(await host.applyInsert(original, change)).toBe(false);
    const stale = host.applyInsert(revalidating, change);
    expect(host.current().pending).toBe(false);
    expect(await stale).toBe(false);
    expect(projectReads()).toBe(0);
    expect(edits).toHaveLength(0);

    details[1].reply.resolve(detail(details[1].target));
    await tick();
    const checked = host.applyInsert(host.current().insert!, change);
    await tick();
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ stamp: { revision: 2 }, edit: { track: 1, insert: 1, params: [3] } });
    edits[0].reply.resolve(applied(mixer(3)));
    expect(await checked).toBe(true);
  });

  it("drops a queued bank write when a different insert opens at the same revision", async () => {
    const { host, seed, details, edits, queue, open } = setup();
    await seed();
    void open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();

    const hold = deferred<void>();
    void queue.enqueue(() => hold.promise, false);
    const write = host.applyInsert(host.current().insert!, { kind: "setInsert", params: [3] });
    void open(1);
    details[1].reply.resolve(detail(details[1].target));
    await tick();
    hold.resolve();
    await tick();
    expect(edits).toHaveLength(0);
    expect(await write).toBe(false);
    expect(host.current().insert?.detail?.insert).toBe(2);
  });

  it("drops unsent previews on cancel and keeps a held field across a refresh", async () => {
    const { host, seed, edits, reads, commit } = setup();
    await seed();
    void commit("live");
    void commit("cancel");
    expect(edits).toHaveLength(0);
    void commit("live");
    const refresh = host.refresh();
    reads[1].resolve(mixer(2));
    await refresh;
    void commit("live");
    const released = commit();
    await tick();
    expect(edits[0].stamp.revision).toBe(2);
    edits[0].reply.resolve(applied(mixer(3)));
    expect(await released).toBe(true);
  });

  it("binds editor actions to the checked owner and stamp before entering the lane", async () => {
    const { host, seed, edits, details, open } = setup();
    await seed();
    void open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    const owner = host.current().insert;
    if (!owner) throw new Error("Missing checked owner");
    host.closeInsert();
    expect(await host.applyInsert(owner, { kind: "applyPreset", preset: "Init" })).toBe(false);
    void open(1);
    details[1].reply.resolve(detail(details[1].target));
    await tick();
    const current = host.current().insert;
    if (!current) throw new Error("Missing checked owner");
    host.closeInsert(owner);
    expect(host.current().insert).toBe(current);
    const params = [1, 2];
    const result = host.applyInsert(current, { kind: "setInsert", params });
    params[0] = 4;
    await tick();
    expect(edits[0]).toMatchObject({ stamp: { generation: 1, revision: 1 }, edit: { kind: "setInsert", track: 1, insert: 2, params: [1, 2] } });
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await result).toBe(true);
    expect(details[2].target).toMatchObject({ track: 1, insert: 2, revision: 2 });
  });

  it("does not publish an in-flight edit to an unmounted host", async () => {
    const { host, edits, seed, commit } = setup();
    await seed();
    const finished = commit();
    await tick();
    let published = 0;
    const unsubscribe = host.subscribe(() => { published++; });
    host.stop();
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await finished).toBe(false);
    expect(published).toBe(0);
    unsubscribe();
  });

  it("keeps route traversal lazy when locking strips for a pending edit", () => {
    let reads = 0;
    const snapshot = mixer();
    const binding = bindMixerSnapshot({ ...snapshot, routeInputs: [
      { track: 0, from: [1] },
      { track: 1, get from() { reads++; return []; } },
    ] });
    const pending = mixerHostControls(binding, true);
    expect(pending.tracks[0].pending).toBe(true);
    expect(reads).toBe(0);
    expect(pending.tracks[0].outputs).toEqual([{ id: pending.master.id, name: "Master" }]);
    expect(reads).toBe(1);
  });
});

describe("edits behind a release", () => {
  it("uses the last of two own releases for the waiting edit and leaves its pending state alone", async () => {
    const { host, seed, edits, commit, strip } = setup();
    await seed();
    const first = commit();
    const second = host.command({ type: "param", phase: "commit", value: -0.5, target: { kind: "pan", nodeId: strip()!.id } });
    const add = host.addTrack(host.current().binding!);
    await tick();
    edits[0].reply.resolve(applied(mixer(2)));
    expect(await first).toBe(true);
    await tick();
    expect(host.current().pending).toBe(true);
    expect(edits[1]).toMatchObject({ edit: { kind: "setFader", pan: -0.5 } });
    edits[1].reply.resolve(applied(mixer(3)));
    expect(await second).toBe(true);
    await tick();
    expect(host.current().pending).toBe(true);
    expect(edits[2]).toMatchObject({ stamp: { revision: 3 }, edit: { kind: "createTrack" } });
    edits[2].reply.resolve(applied(mixer(4)));
    expect(await add).toBe(true);
    expect(host.current()).toMatchObject({ pending: false, error: null });
  });

  it("does not carry a click across an intervening Undo in the project queue", async () => {
    const { host, seed, edits, commit, queue, reads } = setup();
    await seed();
    const release = commit();
    void queue.enqueue(async () => {
      host.observe({ ...project(), projectCanRedo: true });
      reads[1].resolve(mixer(3));
      await tick();
    });
    const add = host.addTrack(host.current().binding!);
    await tick();
    edits[0].reply.resolve(applied(mixer(2)));
    await release;
    expect(await add).toBe(false);
    expect(edits).toHaveLength(1);
    expect(host.current().binding?.stamp.revision).toBe(3);
    expect(host.current().error?.message).toBe("The mixer changed. Try again.");
  });

  it("treats a revision jump in a release reply as a competing change", async () => {
    const { host, seed, edits, commit } = setup();
    await seed();
    const release = commit();
    const add = host.addTrack(host.current().binding!);
    await tick();
    edits[0].reply.resolve(applied(mixer(3)));
    await release;
    expect(await add).toBe(false);
    expect(edits).toHaveLength(1);
    expect(host.current().error?.message).toBe("The mixer changed. Try again.");
  });

  it("keeps a checked preset valid when only a fader moved", async () => {
    const { host, seed, edits, commit, open, details } = setup();
    await seed();
    void open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    const release = commit();
    const apply = host.applyInsert(host.current().insert!, { kind: "applyPreset", preset: "Init" });
    await tick();
    edits[0].reply.resolve(applied(mixer(2)));
    await release;
    await tick();
    expect(edits[1]).toMatchObject({ stamp: { revision: 2 }, edit: { kind: "applyPreset", insert: 1 } });
    edits[1].reply.resolve(applied(mixer(3)));
    expect(await apply).toBe(true);
  });

  it("does not attach a refusal to a strip removed in the reply", async () => {
    const { host, seed, edits, commit, live } = setup();
    await seed();
    const release = commit();
    await tick();
    edits[0].reply.resolve({ status: "refused", state: onlyMaster(), changed: false, createdIds: [], message: "Missing track" });
    expect(await release).toBe(false);
    expect(host.current().error).toBeNull();
    expect(live).not.toHaveBeenCalled();
  });
});

function onlyMaster() {
  const snapshot = mixer(2);
  return { ...snapshot, routeInputs: null, mixer: { ...snapshot.mixer, tracks: snapshot.mixer.tracks.slice(0, 1) } };
}

describe("live move lifetime", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const frame = () => vi.advanceTimersByTimeAsync(17);

  for (const end of ["stop", "retire"] as const) {
    it(end + " restores a held field", async () => {
      const { host, seed, commit, live } = setup();
      await seed();
      void commit("live");
      await frame();
      host[end]();
      await tick();
      expect(live.mock.calls.map(call => call[1])).toEqual([0.5, null]);
    });
  }

  it("discards the last unsent frame when a strip disappears", async () => {
    const { host, seed, commit, live, reads } = setup();
    await seed();
    void commit("live");
    const read = host.refresh();
    reads[1].resolve(onlyMaster());
    await read;
    await frame();
    expect(live).not.toHaveBeenCalled();
  });

  it("restores after a failed live move", async () => {
    const { host, seed, commit, live } = setup();
    await seed();
    live.mockRejectedValueOnce(new Error("No preview"));
    void commit("live");
    await frame();
    expect(live.mock.calls.map(call => call[1])).toEqual([0.5, null]);
    expect(host.current().error?.message).toBe("No preview");
  });

  it("corrects a superseded preview even if the second release beats its first frame", async () => {
    const { seed, commit, live, edits, strip, host } = setup();
    await seed();
    void commit("live");
    await frame();
    const first = commit();
    await tick();
    const second = host.command({ type: "param", phase: "commit", value: -1, target: { kind: "pan", nodeId: strip()!.id } });
    edits[0].reply.reject(new Error("Missed reply"));
    expect(await first).toBe(false);
    await frame();
    expect(live.mock.calls.map(call => call[1])).toEqual([0.5, -1]);
    edits[1].reply.resolve(applied(mixer(2)));
    expect(await second).toBe(true);
  });

  it("a failed release leaves a newer move audible", async () => {
    const { seed, commit, live, edits, strip, host } = setup();
    await seed();
    void commit("live");
    await frame();
    const release = commit();
    void host.command({ type: "param", phase: "live", value: -1, target: { kind: "pan", nodeId: strip()!.id } });
    await frame();
    expect(live.mock.calls.map(call => call[1])).toEqual([0.5, -1]);
    edits[0].reply.reject(new Error("Failed"));
    expect(await release).toBe(false);
    expect(live.mock.calls.map(call => call[1])).toEqual([0.5, -1]);
  });
});

describe("release revision boundaries", () => {
  it("refuses a waiting click when Undo advanced an unchanged release reply", async () => {
    const { host, seed, edits, commit } = setup();
    await seed();
    const release = commit();
    const add = host.addTrack(host.current().binding!);
    await tick();
    edits[0].reply.resolve({ ...applied(mixer(2)), changed: false });
    expect(await release).toBe(true);
    await tick();
    expect(edits).toHaveLength(1);
    expect(await add).toBe(false);
    expect(host.current().error?.message).toBe("The mixer changed. Try again.");
  });

  it("keeps a send drag through the host's own fader release", async () => {
    const { host, seed, edits, commit, strip } = setup();
    const withSend = (revision: number): MixerSnapshot => {
      const state = mixer(revision);
      return { ...state, mixer: { ...state.mixer, nextSendId: 2,
        sends: [{ id: 1, from: 1, to: 0, tap: "pre", gain: 0 }] } };
    };
    await seed(withSend(1));
    const target = { kind: "send", nodeId: strip()!.id, sendId: strip()!.sends[0].id } as const;
    void host.command({ type: "param", phase: "live", target, value: 0.4 });
    const release = commit();
    await tick();
    edits[0].reply.resolve(applied(withSend(2)));
    await release;
    const send = host.command({ type: "param", phase: "commit", target, value: 0.4 });
    await tick();
    expect(edits[1]).toMatchObject({ stamp: { revision: 2 }, edit: { kind: "setSend", send: 1, gain: 0.4 } });
    edits[1].reply.resolve(applied(withSend(3)));
    expect(await send).toBe(true);
  });

  it("reloads an insert still awaiting foreign changes across an own release", async () => {
    const { host, seed, open, details, reads, commit, edits } = setup();
    await seed();
    void open(0);
    details[0].reply.resolve(detail(details[0].target));
    await tick();
    const refresh = host.refresh();
    reads[1].resolve(mixer(2));
    await refresh;
    expect(details[1].target.revision).toBe(2);
    const release = commit();
    await tick();
    edits[0].reply.resolve(applied(mixer(3)));
    await release;
    expect(details[2].target.revision).toBe(3);
    details[2].reply.resolve(detail(details[2].target));
    details[1].reply.resolve(detail(details[1].target));
    await tick();
    expect(host.current().insert?.detail?.revision).toBe(3);
  });
});
