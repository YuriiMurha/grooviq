import { afterEach, describe, expect, it } from "vitest";
import { staleArrangement } from "./refusal";
import { missingClips } from "./audio/media";
import { IPC_LIMITS } from "../api/generated/contract";
import type { ArrangementOperation, ArrangementPage, ArrangementReply, ArrangementStamp } from "../api/arrangement";
import type { ProjectView } from "../api/project";
import type { PatternsView } from "../api/patterns";
import { beginProjectTransition, ProjectCommandQueue, registerSettlement, settleProjectEdits } from "../project/pending";
import { dispatchGlobalHistory, runHistoryLane } from "../project/globalHistory";
import { PlaylistController, readArrangement, type PlaylistAdapter, type PlaylistState } from "./store";

const origin = { generation: 2, replacements: 4 };
const operations: readonly ArrangementOperation[] = [{ kind: "createTrack", name: "Track 1", color: 0 }];
function page(offset = 0, total = 0, ids: number[] = []): ArrangementPage {
  return { generation: 2, revision: 9, offset, total, clips: ids.map(id => ({ id, track: 11, name: `Clip ${id}`, startTick: id * 240, muted: false, content: { type: "pattern", pattern: 7, offsetTick: 0, lengthTicks: 240 } })),
    tracks: [{ id: 11, name: "Track 1", color: 0, mute: false }], audioAssets: [], loopRegion: null,
    playMode: "pattern", songError: null, pendingRequests: [], warnings: [] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

describe("coherent native arrangement pages", () => {
  it("collects every bounded page under one stamp and preserves non-pattern records", async () => {
    const called: number[] = [];
    const snapshot = await readArrangement(async offset => {
      called.push(offset);
      const result = page(offset, 3, offset === 0 ? [12, 13] : [14]);
      if (offset === 2) result.clips = [{ ...result.clips[0], content: { type: "automation", target: { type: "channelPan", channel: 1 }, priority: 20, offsetTick: 0, lengthTicks: 240, pointCount: 2 } }];
      return result;
    }, () => true, 2);
    expect(called).toEqual([0, 2]);
    expect(snapshot.clips.map(clip => clip.id)).toEqual([12, 13, 14]);
    expect(snapshot.clips[2].content.type).toBe("automation");
    expect(snapshot.total).toBe(3);
  });

  it.each(["generation", "revision", "total", "offset", "duplicate", "short", "track-header"] as const)("refuses %s drift instead of publishing a partial list", async kind => {
    await expect(readArrangement(async offset => {
      let result = page(offset, 3, offset === 0 ? [12, 13] : [14]);
      if (offset > 0) {
        if (kind === "generation") result = { ...result, generation: result.generation + 1 };
        if (kind === "revision") result = { ...result, revision: result.revision + 1 };
        if (kind === "total") result.total++;
        if (kind === "offset") result.offset = 0;
        if (kind === "duplicate") result.clips[0].id = 12;
        if (kind === "short") result.clips = [];
        if (kind === "track-header") result.tracks = [{ ...result.tracks[0], name: "Different" }];
      }
      return result;
    }, () => true, 2)).rejects.toThrow();
  });

  it("rejects unsafe totals and replacement during reads before a later request", async () => {
    let calls = 0;
    await expect(readArrangement(async () => { calls++; return page(0, 100_001); }, () => true)).rejects.toThrow();
    expect(calls).toBe(1);
    let current = true;
    await expect(readArrangement(async offset => { current = false; return page(offset, 3, [12, 13]); }, () => current, 2)).rejects.toThrow("project");
    expect(calls).toBe(1);
  });
});

const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function rig(separateTasks = false) {
  const deliver = <T,>(reply: Promise<T>) => separateTasks ? reply.then(async value => { await nextTask(); return value; }) : reply;
  const publications: ProjectView[] = [];
  const queue = new ProjectCommandQueue();
  const effects: string[] = [];
  let projectOrigin = origin;
  let readQueue: PlaylistAdapter["enqueueRead"] = command => queue.enqueue(command, false);
  let seekNative: PlaylistAdapter["seek"] = async () => { effects.push("native-seek"); return { status: "admitted", generation: 2, revision: 9, seekId: "18446744073709551615" }; };
  let current = true, blocked = false, seekBlocked = false, snapshot = page();
  const views: PlaylistState[] = [];
  let invoke: (ops: readonly ArrangementOperation[], stamp: ArrangementStamp) => Promise<ArrangementReply> = async () => {
    effects.push("native-edit"); snapshot = { ...snapshot, revision: 10 };
    return { status: "applied", generation: 2, revision: 10, request: null, createdIds: [20], changed: true, reload: false, message: null, warnings: [] };
  };
  let relink: PlaylistAdapter["relinkAudio"] = async () => { throw new Error("Unexpected relink"); };
  let audioImport: PlaylistAdapter["importAudio"] = async () => { throw new Error("Unexpected import"); };
  let cancelAudio: PlaylistAdapter["cancelAudio"] = async () => { throw new Error("Unexpected cancel"); };
  let read = async (): Promise<ArrangementPage> => { effects.push("read-arrangement"); return snapshot; };
  let sources = async () => ({ generation: snapshot.generation, arrangementRevision: snapshot.revision,
    patterns: [{ id: 7, name: "Clip source", revision: 1, steps: 16 }, { id: 8, name: "Other pattern", revision: 1, steps: 4 }] });
  let selected = 8;
  let select: PlaylistAdapter["selectPattern"] = async (_base, pattern) => {
    selected = pattern;
    snapshot = { ...snapshot, revision: snapshot.revision + 1 };
    return { status: "applied", state: await bank(), settlement: { recordingDisarmed: false, waiting: false } };
  };
  const project = () => ({ generation: projectOrigin.generation, pattern: { id: selected } }) as ProjectView;
  const bank = async (): Promise<PatternsView> => ({ ...await sources(), revision: snapshot.revision, selected, view: project() });
  let latest = project();
  const baseAdapter: Omit<PlaylistAdapter, "readPatterns"> = {
    latestView: () => latest,
    origin: () => ({ ...projectOrigin }), current: at => current && at.generation === projectOrigin.generation && at.replacements === projectOrigin.replacements,
    blocked: () => blocked, seekBlocked: () => seekBlocked, beginTransition: beginProjectTransition,
    enqueueRead: command => readQueue(command), enqueueMutation: command => queue.enqueue(command, true),
    seek: (stamp, tick) => seekNative(stamp, tick),
    readPage: () => deliver(read()), edit: (stamp, ops) => deliver(invoke(ops, stamp)),
    selectPattern: (base, pattern) => select(base, pattern),
    importAudio: (stamp, input, ticket) => audioImport(stamp, input, ticket), relinkAudio: (...args) => relink(...args),
    cancelAudio: (ticket: number) => cancelAudio(ticket),
    readProject: async () => { effects.push("read-project"); if (separateTasks) await nextTask(); return project(); },
    publishProject: (view, at) => { if (!current || at.generation !== projectOrigin.generation) return false; latest = view; publications.push(view); effects.push("publish-project"); return true; },
    changed: state => { effects.push("publish-controller"); views.push(state); },
  };
  const adapter = { ...baseAdapter, readPatterns: () => deliver(bank()) };
  const controller = new PlaylistController(adapter);
  cleanups.push(registerSettlement(() => queue.flush()), registerSettlement(controller.settle));
  return { controller, queue, effects, views, publications, adapter, audioImport: (fn: typeof audioImport) => { audioImport = fn; }, readQueue: (fn: typeof readQueue) => { readQueue = fn; }, seekNative: (fn: typeof seekNative) => { seekNative = fn; }, current: (v: boolean) => { current = v; }, blocked: (v: boolean) => { blocked = v; },
    relink: (fn: typeof relink) => { relink = fn; },
    cancelAudio: (fn: typeof cancelAudio) => { cancelAudio = fn; },
    seekBlocked: (v: boolean) => { seekBlocked = v; },
    invoke: (fn: typeof invoke) => { invoke = fn; }, read: (fn: typeof read) => { read = fn; },
    sources: (fn: typeof sources) => { sources = fn; }, replaceSnapshot: (v: ArrangementPage) => { snapshot = v; },
    select: (fn: typeof select) => { select = fn; }, selectNormally: select,
    adopt: (view: ProjectView) => { latest = view; },
    replaceProject: (next: ArrangementPage) => {
      controller.retire();
      projectOrigin = { generation: next.generation, replacements: projectOrigin.replacements + 1 };
      snapshot = next;
      controller.replaceMedia();
    } };
}

describe("outside edits with a native Playlist page marker", () => {
  const view = { generation: 2 } as ProjectView;
  const bank = (revision: number, playlistChangedAt: number | null = 7) => ({
    generation: 2, arrangementRevision: revision, playlistChangedAt,
    patterns: [{ id: 7, name: "Clip source", revision: 1, steps: 16 },
      { id: 8, name: "Other pattern", revision: 1, steps: 4 }],
  });

  async function ready(extra: Partial<ArrangementPage> = {}) {
    const r = rig();
    r.replaceSnapshot({ ...page(0, 1, [12]), ...extra });
    r.sources(async () => bank(9));
    expect(await r.controller.reload()).toBe(true);
    r.effects.length = 0;
    r.views.length = 0;
    return r;
  }

  it("only offers the Playlist for a referenced asset that is still missing in this project", async () => {
    const asset = { id: 20, sample: { path: "lost.wav", file: null }, missing: true, sourceRate: 48000,
      sourceFrames: 1000, originalTempo: null, originalKey: null };
    const r = await ready({ audioAssets: [asset], clips: [{ ...page(0, 1, [12]).clips[0],
      content: { type: "audio", asset: 20, sourceStart: 0, sourceEnd: 1000, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 } }] });
    const first = r.controller.state.snapshot!;
    let latest = first;
    const valid = missingClips(2, new Set([20]), () => latest);
    expect(valid()).toBe(true);
    for (const change of [{ generation: 3 }, { clips: [] }, { audioAssets: [{ ...asset, missing: false }] },
      { audioAssets: [{ ...asset, id: 21 }] }]) {
      latest = { ...first, ...change };
      expect(valid()).toBe(false);
    }
  });

  it("adopts neutral revisions without rereading pages or blocking, even when a pattern grows", async () => {
    const r = await ready();
    const before = r.controller.state.snapshot!;
    const answer = bank(12);
    answer.patterns[0].steps = 32;
    r.sources(async () => answer);
    await r.controller.projectViewChanged(view);
    const after = r.controller.state.snapshot!;
    expect(after.clips).toBe(before.clips);
    expect(after.tracks).toBe(before.tracks);
    expect(after.audioAssets).toBe(before.audioAssets);
    expect(after.revision).toBe(12);
    expect(after.sourcePeriods[7]).toBe(32 * 240);
    expect(r.effects).not.toContain("read-arrangement");
    expect(r.views.every(state => !state.busy)).toBe(true);
    expect((await r.controller.mutate(before, operations)).status).toBe("stale");
  });

  it.each(["same", "revision", "generation"] as const)(
    "matches the marker read to the full pages when the stamp is %s", async change => {
      const r = await ready();
      let reads = 0;
      const probe = bank(10, 10);
      probe.patterns[0].steps = 32;
      const revision = change === "revision" ? 11 : 10;
      if (change === "generation") probe.generation++;
      r.sources(async () => {
        if (++reads === 1) return probe;
        const latest = bank(revision, revision);
        latest.patterns[0].steps = 24;
        return latest;
      });
      r.read(async () => ({ ...page(0, 1, [13]), revision }));
      await r.controller.projectViewChanged(view);
      expect(reads).toBe(change === "same" ? 1 : 2);
      expect(r.controller.state.snapshot).toMatchObject({
        generation: 2, revision, clips: [{ id: 13 }],
        sourcePeriods: { 7: (change === "same" ? 32 : 24) * 240 },
      });
    });

  it("uses the matching pattern list once when history needs fresh pages", async () => {
    const r = await ready();
    let reads = 0;
    r.sources(async () => { reads++; return bank(10, 10); });
    r.replaceSnapshot({ ...page(0, 1, [13]), revision: 10 });
    expect(await r.controller.publishHistory(origin, page(), {
      status: "applied", generation: 2, revision: 10, effect: { kind: "arrangement" },
    }, () => true)).toBe(true);
    expect(reads).toBe(1);
    expect(r.controller.state.snapshot?.clips[0].id).toBe(13);
  });

  it.each(["new clip", "missing", "fractional", "regressed", "older guard", "other generation", "unknown source", "bad steps", "failed read"])(
    "reads authoritative pages after %s", async fault => {
      const r = await ready();
      const probe = bank(10);
      let first = true;
      r.replaceSnapshot({ ...page(0, 1, [13]), revision: 10 });
      r.sources(async () => {
        if (!first) return bank(10, 10);
        first = false;
        switch (fault) {
          case "new clip": probe.playlistChangedAt = 10; break;
          case "missing": probe.playlistChangedAt = null; break;
          case "fractional": probe.playlistChangedAt = 7.5; break;
          case "regressed": probe.playlistChangedAt = 6; break;
          case "older guard": probe.arrangementRevision = 8; break;
          case "other generation": probe.generation++; break;
          case "unknown source": probe.patterns[0].id = 32; break;
          case "bad steps": probe.patterns[0].steps = 0; break;
          case "failed read": throw new Error("lost marker");
        }
        return probe;
      });
      await r.controller.projectViewChanged(view);
      expect(r.effects.filter(x => x === "read-arrangement")).toHaveLength(1);
      expect(r.controller.state.snapshot?.clips[0].id).toBe(13);
      expect(r.views.some(state => state.busy)).toBe(true);
    });

  it.each([{ songError: "invalid" }, { warnings: ["missing"] }, { pendingRequests: [4] }])(
    "does not reuse pages carrying %o", async extra => {
      const r = await ready(extra);
      await r.controller.projectViewChanged(view);
      expect(r.effects).toContain("read-arrangement");
    });

  it("drops a marker delivered after replacement, even when the new revision matches", async () => {
    const r = await ready();
    const started = deferred<void>(), held = deferred<ReturnType<typeof bank>>();
    r.sources(() => { started.resolve(); return held.promise; });
    const check = r.controller.projectViewChanged(view);
    await started.promise;
    expect(r.controller.state.busy).toBe(false);
    r.replaceProject({ ...page(0, 1, [77]), generation: 3 });
    held.resolve(bank(10));
    await check;
    expect(r.controller.state.snapshot).toBeNull();
    r.sources(async () => ({ ...bank(9), generation: 3 }));
    await r.controller.projectViewChanged({ ...view, generation: 3 });
    expect(r.effects).toContain("read-arrangement");
    expect(r.controller.state.snapshot?.clips[0].id).toBe(77);
  });

  // Match native: a stale guard refuses and requires a refresh. A valid move
  // returns a one-row patch whose base must be the guard actually sent.
  const move = { kind: "move", clip: 12, track: 11, startTick: 9600 } as const;
  const drop = { track: 11, startTick: 0, name: "Break", path: "/qa/Break.wav" };
  function enforceGuard(r: Awaited<ReturnType<typeof ready>>) {
    const sent: number[] = [];
    const submit = async (stamp: ArrangementStamp, audio: boolean): Promise<ArrangementReply> => {
      sent.push(stamp.revision);
      if (stamp.revision !== 10) return { status: "refused", generation: 2, revision: 10, changed: false,
        createdIds: [], request: null, reload: true, message: "Stale arrangement revision", warnings: [] };
      const replacement = { ...page(0, 1, [12]).clips[0], startTick: move.startTick };
      r.replaceSnapshot({ ...page(0, 1, [12]), revision: 11, clips: [replacement] });
      r.sources(async () => bank(11, 11));
      return { status: "applied", generation: 2, revision: 11, changed: true,
        createdIds: [], request: audio ? 1 : null, reload: false, message: null, warnings: [],
        patch: audio ? undefined : { baseGeneration: 2, baseRevision: 10, previousTotal: 1, total: 1,
          rows: [{ index: 0, previousId: 12, replacement }], warnings: [], pendingRequests: [], songError: null,
          view: { generation: 2, pattern: { id: 8, steps: 4 }, channels: [], patternRevision: 1, notesRevision: 1 } as unknown as ProjectView } };
    };
    r.invoke((_, stamp) => submit(stamp, false));
    r.audioImport(stamp => submit(stamp, true));
    return sent;
  }

  it.each(["during preflight", "before React", "before admission"])(
    "dispatches against the certified revision when a fader publishes %s", async timing => {
      const r = await ready();
      const sent = enforceGuard(r);
      const gate = deferred<void>();
      let checks = 0;
      const fader = r.queue.enqueue(async () => {
        await gate.promise;
        r.sources(async () => { checks++; return bank(10); });
        r.adopt(view);
        if (timing === "during preflight") await r.controller.projectViewChanged(view);
      });
      if (timing === "before admission") { gate.resolve(); await fader; }
      const edit = r.controller.mutate(page(), [move]);
      expect(r.controller.state.busy).toBe(true);
      gate.resolve();
      expect(await edit).toMatchObject({ status: "applied" });
      expect(sent).toEqual([10]);
      expect(checks).toBe(1);
      expect(r.effects).not.toContain("read-arrangement");
      expect(r.controller.state).toMatchObject({ busy: false, requiresRefresh: false, snapshot: { revision: 11 } });
      expect(await settleProjectEdits()).toBe(true);
    });

  it.each(["changed clip", "changed period", "failed read"])(
    "drops an admitted move cleanly when a late view reveals a %s", async change => {
      const r = await ready();
      const sent = enforceGuard(r);
      const gate = deferred<void>();
      void r.queue.enqueue(async () => {
        await gate.promise;
        const answer = bank(10, change === "changed period" ? 7 : 10);
        if (change === "changed period") answer.patterns[0].steps = 32;
        r.sources(async () => answer);
        r.replaceSnapshot({ ...page(0, 1, [change === "changed period" ? 12 : 13]), revision: 10 });
        if (change === "failed read") r.read(async () => { throw new Error("Page unavailable"); });
        r.adopt(view);
        await r.controller.projectViewChanged(view);
      });
      const edit = r.controller.mutate(page(), [move]);
      const saving = settleProjectEdits();
      gate.resolve();
      expect(await edit).toEqual({ status: "blocked" });
      expect(sent).toEqual([]);
      expect(await saving).toBe(true);
      expect(await settleProjectEdits()).toBe(true);
      expect(r.controller.unsettled()).toBe(false);
      expect(r.controller.state).toMatchObject({ busy: false, requiresRefresh: false });
      if (change === "failed read") expect(r.controller.state.snapshot).toBeNull();
      else if (change === "changed period") expect(r.controller.state.snapshot?.sourcePeriods[7]).toBe(7680);
      else expect(r.controller.state.snapshot?.clips[0].id).toBe(13);
    });

  it.each(["another view", "replacement"])("blocks the edit if %s arrives during the pre-send check", async change => {
    const r = await ready();
    const sent = enforceGuard(r);
    const started = deferred<void>(), held = deferred<ReturnType<typeof bank>>();
    r.sources(() => { started.resolve(); return held.promise; });
    r.adopt(view);
    const edit = r.controller.mutate(page(), [move]);
    await started.promise;
    if (change === "replacement") r.replaceProject({ ...page(), generation: 3, revision: 0 });
    else r.adopt({ ...view });
    held.resolve(bank(10));
    expect(await edit).toEqual({ status: "blocked" });
    expect(sent).toEqual([]);
    if (change === "replacement") expect(r.controller.state.snapshot).toBeNull();
    expect(await settleProjectEdits()).toBe(true);
  });

  it("checks the latest view before sending a waiting drop to the decoder", async () => {
    const r = await ready();
    const gate = deferred<void>();
    void r.queue.enqueue(async () => {
      await gate.promise;
      r.adopt(view);
      r.sources(async () => bank(10));
    });
    const sent = enforceGuard(r);
    const work = r.controller.importAudio(page(), drop);
    gate.resolve();
    expect((await work).status).toBe("applied");
    expect(sent).toEqual([10]);
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it.each(["missing", "removed", "restored", "present at click", "another view"])(
    "after a full read the relink checks the original missing asset: %s", async state => {
      const asset = { id: 20, sample: { path: "lost.wav", file: null }, missing: true, sourceRate: 48000,
        sourceFrames: 1000, originalTempo: null, originalKey: null };
      const warnings = ["Audio asset 20 is missing. Select a clip and choose Find file… to hear it."];
      const r = await ready({ audioAssets: [{ ...asset, missing: state !== "present at click" }], warnings });
      const gate = deferred<void>();
      void r.queue.enqueue(async () => {
        await gate.promise;
        r.adopt(view);
        r.sources(async () => bank(10));
        r.read(async () => {
          if (state === "another view") r.adopt({ ...view });
          return { ...page(0, 1, [13]), revision: 10, warnings, audioAssets: state === "removed" ? [] :
            [{ ...asset, missing: state !== "restored" }] };
        });
      });
      const sent: number[] = [];
      r.relink(async stamp => {
        sent.push(stamp.revision);
        r.sources(async () => bank(11, 11));
        r.read(async () => ({ ...page(0, 1, [13]), revision: 11, audioAssets: [{ ...asset, missing: false }] }));
        return { generation: 2, revision: 11, status: "applied", changed: true, request: 1,
          createdIds: [], reload: false, message: null, warnings: [] };
      });
      const work = r.controller.relinkAudio(page(), asset.id, drop.path);
      gate.resolve();
      expect((await work).status).toBe(state === "missing" ? "applied" : "stale");
      expect(sent).toEqual(state === "missing" ? [10] : []);
      expect(r.controller.state.requiresRefresh).toBe(false);
      expect(await settleProjectEdits()).toBe(true);
    });

  it("checks a late volume publication inside the queued seek", async () => {
    const r = await ready();
    const gate = deferred<void>();
    void r.queue.enqueue(async () => {
      await gate.promise;
      r.adopt(view);
      r.sources(async () => bank(10));
    });
    const sent: number[] = [];
    r.seekNative(async stamp => {
      sent.push(stamp.revision);
      return stamp.revision === 10 ? { status: "admitted", generation: 2, revision: 10, seekId: "7" }
        : { status: "refused", message: "Stale arrangement revision" };
    });
    const seek = r.controller.seek(page(), 960);
    gate.resolve();
    expect(await seek).toBe(7n);
    expect(sent).toEqual([10]);
    expect(r.effects).not.toContain("read-arrangement");
    expect(r.controller.state.message).toBeNull();
  });

  it("checks again when a new view was adopted during a full page read", async () => {
    const r = await ready();
    const started = deferred<void>(), held = deferred<ArrangementPage>();
    r.read(() => { started.resolve(); return held.promise; });
    const reload = r.controller.reload();
    await started.promise;
    r.adopt(view);
    await r.controller.projectViewChanged(view);
    held.resolve(page(0, 1, [12]));
    expect(await reload).toBe(true);
    const sent = enforceGuard(r);
    r.sources(async () => bank(10));
    expect((await r.controller.mutate(page(), [move])).status).toBe("applied");
    expect(sent).toEqual([10]);
  });

  for (const timing of ["queued", "reading"]) it.each(["edit", "drop", "seek"])(
    "sends %s once at the new guard with the check " + timing, async kind => {
      const r = await ready();
      const gate = deferred<void>(), started = deferred<void>();
      if (timing === "queued") void r.queue.enqueue(() => gate.promise, false);
      r.sources(async () => { started.resolve(); await gate.promise; return bank(10); });
      const sent = enforceGuard(r);
      r.seekNative(async stamp => {
        sent.push(stamp.revision);
        return { status: "admitted", generation: 2, revision: 10, seekId: "9" };
      });
      const check = r.controller.projectViewChanged(view);
      if (timing === "reading") await started.promise;
      expect(r.controller.state.busy).toBe(false);
      const work = kind === "edit" ? r.controller.mutate(page(), [move]) : kind === "drop"
        ? r.controller.importAudio(page(), drop) : r.controller.seek(page(), 240);
      gate.resolve();
      await check;
      expect(r.controller.state.busy).toBe(kind === "edit");
      expect(r.controller.state.media).toBe(kind === "drop" ? "import" : null);
      expect(r.controller.state.snapshot?.revision).toBe(10);
      if (kind === "seek") expect(await work).toBe(9n);
      else expect(await work).toMatchObject({ status: "applied" });
      expect(sent).toEqual([10]);
      expect(r.effects.filter(x => x === "read-arrangement")).toHaveLength(kind === "drop" ? 1 : 0);
      expect(r.controller.state).toMatchObject({ busy: false, media: null, requiresRefresh: false, message: null });
      expect(await settleProjectEdits()).toBe(true);
    });

  it.each(["edit", "drop", "seek"])("a full read keeps the admitted %s out of changed pages", async kind => {
    const r = await ready();
    const started = deferred<void>(), held = deferred<ReturnType<typeof bank>>();
    r.sources(() => { started.resolve(); return held.promise; });
    const check = r.controller.projectViewChanged(view);
    await started.promise;
    const sent = enforceGuard(r);
    const work = kind === "edit" ? r.controller.mutate(page(), [move]) : kind === "drop"
      ? r.controller.importAudio(page(), drop) : r.controller.seek(page(), 240);
    r.replaceSnapshot({ ...page(0, 1, [13]), revision: 10 });
    r.sources(async () => bank(10, 10));
    held.resolve(bank(10, 10));
    await check;
    expect(r.effects).toContain("read-arrangement");
    expect(r.controller.state.busy).toBe(kind === "edit");
    expect(r.controller.state.snapshot?.clips[0].id).toBe(13);
    if (kind === "seek") expect(await work).toBeUndefined();
    else expect(await work).toEqual({ status: kind === "edit" ? "blocked" : "stale" });
    expect(sent).toEqual([]);
    expect(r.effects).not.toContain("native-seek");
    expect(r.controller.state).toMatchObject({ busy: false, media: null, requiresRefresh: false, message: null });
    expect(r.controller.unsettled()).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it.each(["clips", "tracks", "generation"] as const)("does not retarget across a different %s alone", async field => {
    const r = await ready();
    const sent = enforceGuard(r);
    const release = deferred<boolean>();
    cleanups.push(registerSettlement(() => release.promise));
    r.sources(async () => bank(10));
    const check = r.controller.projectViewChanged(view);
    const edit = r.controller.mutate(page(), [move]);
    await check;
    // Isolate each identity check even though a full read normally replaces both arrays.
    const snapshot = r.controller.state.snapshot!;
    Object.assign(snapshot, { [field]: field === "generation" ? 3 : snapshot[field].slice() });
    release.resolve(true);
    expect(await edit).toEqual({ status: "blocked" });
    expect(sent).toEqual([]);
    expect(await settleProjectEdits()).toBe(true);
  });

  it("validates the acknowledgement against the guard sent, not the one at admission", async () => {
    const r = await ready();
    r.sources(async () => bank(10));
    r.invoke(async () => ({ status: "applied", generation: 2, revision: 10, changed: true,
      createdIds: [], request: null, reload: false, message: null, warnings: [] }));
    const check = r.controller.projectViewChanged(view);
    const edit = r.controller.mutate(page(), [move]);
    await check;
    expect(await edit).toMatchObject({ status: "unpublished", native: "unknown" });
    expect(r.controller.state.requiresRefresh).toBe(true);
    expect(await settleProjectEdits()).toBe(false);
  });

  it("drops a resize calculated for the old pattern period while the pages stay the same", async () => {
    const initial = page(0, 1, [12]);
    const clip = { ...initial.clips[0], content: { type: "pattern", pattern: 7, offsetTick: 0, lengthTicks: 4800 } as const };
    const r = await ready({ clips: [clip] });
    const sent = enforceGuard(r);
    const answer = bank(10);
    answer.patterns[0].steps = 32;
    r.sources(async () => answer);
    const check = r.controller.projectViewChanged(view);
    // Trimming 3840 ticks wraps to zero at 16 steps, but not at 32.
    const edit = r.controller.mutate(page(), [{ kind: "resize", clip: clip.id, startTick: clip.startTick + 3840,
      content: { ...clip.content, lengthTicks: 960 } }]);
    await check;
    expect(r.controller.state.snapshot?.sourcePeriods[7]).toBe(7680);
    expect(await edit).toEqual({ status: "blocked" });
    expect(sent).toEqual([]);
    expect(await settleProjectEdits()).toBe(true);
  });

  it.each(["old", "refused", "applied"])("checks an audio reply against the guard sent: %s", async outcome => {
    const r = await ready();
    r.sources(async () => bank(10));
    const sent: number[] = [];
    r.audioImport(async stamp => {
      sent.push(stamp.revision);
      const common = { generation: 2, revision: 10, request: 1, createdIds: [], warnings: [] };
      return outcome === "applied" ? { ...common, status: "applied", changed: true, reload: false, message: null }
        : { ...common, status: "refused", changed: false, revision: outcome === "old" ? 9 : 10,
          reload: true, message: "Invalid destination" };
    });
    const check = r.controller.projectViewChanged(view);
    const edit = r.controller.importAudio(page(), drop);
    await check;
    const result = await edit;
    expect(sent).toEqual([10]);
    if (outcome === "refused") {
      expect(result.status).toBe("refused");
      expect(r.controller.state.requiresRefresh).toBe(false);
    } else {
      expect(result).toMatchObject({ status: "unpublished", native: "unknown" });
      expect(r.controller.state.requiresRefresh).toBe(true);
    }
    expect(r.effects).not.toContain("read-arrangement");
  });

  it("keeps the first Save clean when a failed full read blocks a queued click", async () => {
    const r = await ready();
    const sent = enforceGuard(r);
    r.sources(async () => bank(10, 10));
    r.read(async () => { throw new Error("Page unavailable"); });
    const check = r.controller.projectViewChanged(view);
    const edit = r.controller.mutate(page(), [move]);
    await check;
    expect(r.controller.state.snapshot).toBeNull();
    expect(await edit).toEqual({ status: "blocked" });
    expect(sent).toEqual([]);
    expect(r.controller.unsettled()).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it("a Mixer Undo checking its marker leaves busy with the admitted edit", async () => {
    const r = await ready();
    const started = deferred<void>(), held = deferred<ReturnType<typeof bank>>();
    r.sources(() => { started.resolve(); return held.promise; });
    const sent = enforceGuard(r);
    const history = r.queue.enqueue(() => r.controller.publishHistory(origin, page(), {
      status: "applied", generation: 2, revision: 10, effect: { kind: "arrangement" },
    }, () => true));
    await started.promise;
    const edit = r.controller.mutate(page(), [move]);
    held.resolve(bank(10));
    expect(await history).toBe(true);
    expect(r.controller.state.busy).toBe(true);
    expect(r.controller.state.snapshot?.revision).toBe(10);
    expect((await edit).status).toBe("applied");
    expect(sent).toEqual([10]);
    expect(r.effects).not.toContain("read-arrangement");
    expect(r.controller.state.busy).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it.each([{ total: 2 }, { playlistChangedAt: 10 }, { complete: false }])("discards an inconsistent cached page %o", async fault => {
    const r = await ready();
    Object.assign(r.controller.state.snapshot!, fault);
    let reads = 0;
    r.sources(async () => { reads++; return bank(11, 10); });
    r.replaceSnapshot({ ...page(0, 1, [14]), revision: 11 });
    await r.controller.projectViewChanged(view);
    expect(reads).toBe(1); // Only the bank after the pages, no reuse attempt.
    expect(r.views[0].busy).toBe(true);
    expect(r.controller.state.snapshot?.clips[0].id).toBe(14);
  });

  it("uses a full read after a seek error even with a valid marker", async () => {
    const r = await ready();
    r.seekNative(async () => ({ status: "refused", message: "Seek refused" }));
    await r.controller.seek(page(), 240);
    expect(r.controller.state.message).toBeTruthy();
    await r.controller.projectViewChanged(view);
    expect(r.effects).toContain("read-arrangement");
    expect(r.controller.state.message).toBeNull();
  });

  it("keeps the previous waveform version across a certified Mixer Undo", async () => {
    const r = await ready();
    r.relink(async () => {
      r.replaceSnapshot({ ...page(), revision: 10 });
      r.sources(async () => bank(10, 10));
      return { status: "applied", generation: 2, revision: 10, changed: true,
        request: 1, createdIds: [], reload: false, message: null, warnings: [] };
    });
    expect((await r.controller.relinkAudio(page(), 20, "/qa/other.wav")).status).toBe("applied");
    expect(r.effects).toContain("read-arrangement");
    r.effects.length = 0;
    r.sources(async () => bank(11, 10));
    expect(await r.controller.publishHistory(origin, r.controller.state.snapshot!, {
      status: "applied", generation: 2, revision: 11, effect: { kind: "arrangement" },
    }, () => true)).toBe(true);
    expect(r.effects).not.toContain("read-arrangement");
    expect(r.controller.state.waveformVersions.get(20)).toBe(1);
  });

  it.each(["generation", "pattern"] as const)("checks the project view's %s before reuse", async fault => {
    const r = await ready();
    const read = r.adapter.readPatterns;
    r.adapter.readPatterns = async () => {
      r.adapter.readPatterns = read;
      const valid = await read();
      return { ...valid, view: fault === "generation" ? { ...valid.view, generation: 3 } :
        { ...valid.view, pattern: { ...valid.view.pattern, id: 7 } } };
    };
    await r.controller.projectViewChanged(view);
    expect(r.effects).toContain("read-arrangement");
  });

  it.each(["older reply", "snapshot changed"])("rechecks the marker before publishing history with %s", async fault => {
    const r = await ready();
    const held = deferred<ReturnType<typeof bank>>();
    r.sources(() => held.promise);
    const history = r.controller.publishHistory(origin, page(), {
      status: "applied", generation: 2, revision: 10, effect: { kind: "arrangement" },
    }, () => true);
    expect(r.controller.state.busy).toBe(false);
    r.replaceSnapshot({ ...page(0, 1, [21]), revision: 11 });
    r.sources(async () => bank(11, 11));
    if (fault === "snapshot changed") {
      await r.controller.reload();
      r.effects.length = 0;
    }
    held.resolve(bank(fault === "older reply" ? 9 : 10));
    expect(await history).toBe(true);
    expect(r.effects).toContain("read-arrangement");
    expect(r.controller.state.snapshot).toMatchObject({ revision: 11, clips: [{ id: 21 }] });
  });

  it("does not skip a clip change followed by a neutral edit during an earlier read", async () => {
    const r = await ready();
    const started = deferred<void>(), held = deferred<ReturnType<typeof bank>>();
    r.sources(() => { started.resolve(); return held.promise; });
    const early = r.controller.projectViewChanged(view);
    await started.promise;
    r.replaceSnapshot({ ...page(0, 1, [13]), revision: 12 });
    r.sources(async () => bank(12, 11));
    const later = r.controller.projectViewChanged({ ...view });
    held.resolve(bank(10));
    await Promise.all([early, later]);
    expect(r.effects.filter(x => x === "read-arrangement")).toHaveLength(1);
    expect(r.controller.state.snapshot).toMatchObject({ revision: 12, clips: [{ id: 13 }] });
  });

  it.each(["project", "arrangement"] as const)("keeps pages for certified %s Undo", async kind => {
    const r = await ready();
    r.sources(async () => bank(10));
    const result = await dispatchGlobalHistory(origin, false, {
      isCurrent: () => true, blocked: () => false, settle: async () => true,
      stamp: () => ({ generation: 2, revision: 9 }),
      invoke: async () => ({ status: "applied", generation: 2, revision: 10, effect: { kind } }),
      ordered: command => runHistoryLane(origin, command, {
        enqueueMutation: fn => r.queue.enqueue(fn, true), current: () => true,
        publishArrangement: r.controller.publishHistory,
        readView: async () => view,
        readPatterns: async () => { throw new Error("redundant pattern read"); },
        adopt: v => r.publications.push(v),
        invalidate: () => { throw new Error("unexpected note refresh"); },
      }),
    });
    expect(result.status).toBe("applied");
    expect(r.publications).toHaveLength(1);
    expect(r.publications[0] === view).toBe(kind === "project");
    await r.controller.projectViewChanged(r.publications[0]);
    expect(r.effects).not.toContain("read-arrangement");
    expect(r.controller.state.snapshot?.revision).toBe(10);
    expect(r.views.every(state => !state.busy)).toBe(true);
  });
});

describe("automatic Playlist observation after separately delivered replies", () => {
  async function publishedEdit() {
    const r = rig(true);
    await r.controller.reload();
    r.effects.length = 0;
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("applied");
    expect(r.publications).toHaveLength(1);
    expect(r.controller.state.busy).toBe(false);
    await nextTask();
    return { ...r, view: r.publications[0], reads: () => r.effects.filter(e => e === "read-arrangement").length };
  }

  it("uses the complete read once, even when adoption is observed after busy clears", async () => {
    const r = await publishedEdit();
    await r.controller.projectViewChanged(r.view);
    expect(r.reads()).toBe(1);
    await r.controller.projectViewChanged(r.view);
    expect(r.reads()).toBe(2);
  });

  it("forgets an unobserved adoption when an equal but different view arrives first", async () => {
    const r = await publishedEdit();
    await r.controller.projectViewChanged({ ...r.view });
    expect(r.reads()).toBe(2);
    await r.controller.projectViewChanged(r.view);
    expect(r.reads()).toBe(3);
  });

  it("rereads the new project when the old view arrives late", async () => {
    const r = await publishedEdit();
    r.replaceProject({ ...page(0, 1, [14]), generation: 3, revision: 0 });
    await r.controller.projectViewChanged(r.view);
    expect(r.controller.state.snapshot).toMatchObject({ generation: 3, revision: 0, clips: [{ id: 14 }] });
    expect(r.reads()).toBe(2);
  });

  it("always rereads to recover an unpublished native edit", async () => {
    const r = await publishedEdit();
    r.invoke(async () => ({ status: "applied", generation: 2, revision: 11, changed: true,
      createdIds: [21], reload: false, message: null, request: null, warnings: [] }));
    r.read(async () => { throw new Error("lost page"); });
    const result = await r.controller.mutate({ generation: 2, revision: 10 }, operations);
    expect(result.status).toBe("unpublished");
    expect(r.controller.state.requiresRefresh).toBe(true);
    const recovered = { ...page(0, 1, [15]), revision: 11 };
    r.replaceSnapshot(recovered);
    r.read(async () => recovered);
    await r.controller.projectViewChanged(r.view);
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(r.controller.state.snapshot?.revision).toBe(11);
    expect(r.publications).toHaveLength(2);
  });
});

describe("playlist intent and native publication in the existing Session lane", () => {
  it("captures the actual clip source period rather than an unrelated selected pattern", async () => {
    const r = rig(); r.replaceSnapshot(page(0, 1, [12]));
    expect(await r.controller.reload()).toBe(true);
    expect(r.controller.state.snapshot).toMatchObject({ sourcePeriods: { 7: 3840 } });
    expect(r.effects).not.toContain("native-edit");
  });

  it.each(["generation", "arrangementRevision", "zeroSteps", "tooManySteps", "missingSource"] as const)("rejects %s source metadata before publishing editable clips", async kind => {
    const r = rig(); r.replaceSnapshot(page(0, 1, [12]));
    r.sources(async () => ({ generation: kind === "generation" ? 3 : 2,
      arrangementRevision: kind === "arrangementRevision" ? 10 : 9,
      patterns: kind === "missingSource" ? [] : [{ id: 7, name: "Clip source", revision: 1, steps: kind === "zeroSteps" ? 0 : kind === "tooManySteps" ? IPC_LIMITS.maxSteps + 1 : 16 }] }));
    expect(await r.controller.reload()).toBe(false);
    expect(r.controller.state.snapshot).toBeNull();
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("stale");
    expect(r.effects).not.toContain("native-edit");
  });

  it("cannot reuse source length read after the arrangement revision changed", async () => {
    const r = rig(); r.replaceSnapshot(page(0, 1, [12]));
    r.sources(async () => {
      r.replaceSnapshot({ ...page(0, 1, [12]), revision: 10 });
      return { generation: 2, arrangementRevision: 10, patterns: [{ id: 7, name: "Clip source", revision: 2, steps: 8 }] };
    });
    expect(await r.controller.reload()).toBe(false);
    expect(r.controller.state.snapshot).toBeNull();
    expect(r.effects).not.toContain("publish-project");
  });

  it("owns unsaved intent before awaiting and Save waits through canonical publication", async () => {
    const r = rig(); await r.controller.reload();
    r.effects.length = 0;
    const admitted = deferred<ArrangementReply>();
    r.invoke(async () => { r.effects.push("native-held"); return admitted.promise; });
    const command = r.controller.mutate({ generation: 2, revision: 9 }, operations);
    expect(r.controller.unsettled()).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    const finishSave = beginProjectTransition();
    cleanups.push(finishSave);
    let saved = false;
    const saving = settleProjectEdits().then(ok => { expect(ok).toBe(true); r.effects.push("save-snapshot"); saved = true; });
    expect(saved).toBe(false);
    r.replaceSnapshot({ ...page(), revision: 10 });
    admitted.resolve({ status: "applied", generation: 2, revision: 10, changed: true, createdIds: [20], reload: false, message: null, request: null, warnings: [] });
    expect((await command).status).toBe("applied");
    await saving; finishSave();
    expect(r.effects.indexOf("publish-project")).toBeLessThan(r.effects.indexOf("save-snapshot"));
    expect(r.controller.state.snapshot?.revision).toBe(10);
    expect(r.controller.unsettled()).toBe(false);
  });

  it("refuses a second intent during preflight instead of creating a settlement cycle", async () => {
    const r = rig(); await r.controller.reload();
    const held = deferred<ArrangementReply>(); r.invoke(async () => held.promise);
    const first = r.controller.mutate({ generation: 2, revision: 9 }, operations);
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("blocked");
    held.resolve({ status: "applied", generation: 2, revision: 10, changed: true, createdIds: [20], reload: false, message: null, request: null, warnings: [] });
    r.replaceSnapshot({ ...page(), revision: 10 });
    expect((await first).status).toBe("applied");
  });

  it("observes the settled revision after cancellation before allowing a fresh Apply and Save", async () => {
    const r = rig();
    await r.controller.reload();
    const settling = deferred<void>();
    const settled = deferred<boolean>();
    const unregister = registerSettlement(() => { settling.resolve(); return settled.promise; });
    cleanups.push(unregister);
    const settings: readonly ArrangementOperation[] = [{
      kind: "setAutomationClip", clip: 12, target: { type: "channelPan", channel: 1 }, priority: 8,
    }];
    const edits: ArrangementStamp[] = [];
    r.invoke(async (_ops, stamp) => {
      edits.push(stamp);
      r.replaceSnapshot({ ...page(), revision: 11 });
      return { status: "applied", generation: 2, revision: 11, changed: true, request: null, createdIds: [], reload: false, message: null, warnings: [] };
    });
    const pending = r.controller.mutate({ generation: 2, revision: 9 }, settings, () => false);
    await settling.promise;
    r.replaceSnapshot({ ...page(), revision: 10 });
    const observedDuringSettlement = await r.controller.reload();
    settled.resolve(true);
    expect(observedDuringSettlement).toBe(false);
    expect(await pending).toEqual({ status: "cancelled" });
    expect(edits).toEqual([]);
    expect(r.controller.state.snapshot?.revision).toBe(10);
    expect((await r.controller.mutate({ generation: 2, revision: 10 }, settings)).status).toBe("applied");
    expect(edits).toEqual([{ generation: 2, revision: 10 }]);
    expect(await settleProjectEdits()).toBe(true);
  });

  it("keeps native refusal distinct and consumes its failure once at Save settlement", async () => {
    const r = rig(); await r.controller.reload();
    r.invoke(async () => ({ status: "refused", generation: 2, revision: 9, changed: false, createdIds: [], reload: false, message: "Admission refused", request: null, warnings: [] }));
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("refused");
    expect(r.controller.state.snapshot?.revision).toBe(9);
    expect(await settleProjectEdits()).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
    expect(r.controller.state.message).toBe("Admission refused");
  });

  it("retains an applied-but-unpublished obligation and blocks Save until actual refresh", async () => {
    const r = rig(); await r.controller.reload();
    r.read(async () => { throw new Error("read lost"); });
    const result = await r.controller.mutate({ generation: 2, revision: 9 }, operations);
    expect(result.status).toBe("unpublished");
    if (result.status !== "unpublished") throw new Error("Expected known native acceptance");
    expect(result.native).toBe("applied");
    expect(r.controller.state.requiresRefresh).toBe(true);
    expect(await settleProjectEdits()).toBe(false);
    expect(await settleProjectEdits()).toBe(false);
    const count = r.effects.filter(e => e === "native-edit").length;
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("blocked");
    expect(r.effects.filter(e => e === "native-edit")).toHaveLength(count);
    r.read(async () => ({ ...page(), revision: 10 }));
    await r.controller.reload();
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it("never publishes a held old-project reply or retargets its captured clip", async () => {
    const r = rig(); await r.controller.reload();
    const started = deferred<void>(), held = deferred<ArrangementReply>();
    let captured: readonly ArrangementOperation[] = [];
    r.invoke(async ops => { captured = ops; started.resolve(); return held.promise; });
    const ops: ArrangementOperation[] = [{ kind: "move", clip: 12, track: 11, startTick: 240 }];
    const pending = r.controller.mutate({ generation: 2, revision: 9 }, ops);
    ops[0] = { kind: "move", clip: 99, track: 77, startTick: 999 };
    await started.promise;
    expect(captured).toEqual([{ kind: "move", clip: 12, track: 11, startTick: 240 }]);
    r.current(false); r.controller.retire();
    const count = r.effects.filter(e => e === "publish-project").length;
    held.resolve({ status: "applied", generation: 2, revision: 10, changed: true, createdIds: [], reload: false, message: null, request: null, warnings: [] });
    expect((await pending).status).toBe("stale");
    expect(r.effects.filter(e => e === "publish-project")).toHaveLength(count);
    expect(r.controller.state.snapshot).toBeNull();
  });

  it("rejects stale captured revisions before native I/O rather than using a newer stamp", async () => {
    const r = rig(); await r.controller.reload();
    expect((await r.controller.mutate({ generation: 2, revision: 8 }, operations)).status).toBe("stale");
    r.blocked(true);
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("blocked");
    expect(r.effects).not.toContain("native-edit");
  });

  it("keeps unknown invocation outcome protected without claiming native refusal or retrying", async () => {
    const r = rig(); await r.controller.reload();
    r.invoke(async () => { r.effects.push("native-unknown"); throw new Error("IPC disconnected"); });
    const result = await r.controller.mutate({ generation: 2, revision: 9 }, operations);
    expect(result).toEqual({ status: "unpublished", native: "unknown", message: "IPC disconnected" });
    expect(r.controller.state.requiresRefresh).toBe(true);
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("blocked");
    expect(r.effects.filter(effect => effect === "native-unknown")).toHaveLength(1);
    expect(await settleProjectEdits()).toBe(false);
  });

  it("a failed observation disables stale editing without inventing unsaved native work", async () => {
    const r = rig(); await r.controller.reload();
    r.read(async () => { throw new Error("page unavailable"); });
    expect(await r.controller.reload()).toBe(false);
    expect(r.controller.state.snapshot).toBeNull();
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect((await r.controller.mutate({ generation: 2, revision: 9 }, operations)).status).toBe("stale");
    expect(r.effects).not.toContain("native-edit");
    expect(await settleProjectEdits()).toBe(true);
  });

  it("ordinary observations never re-adopt ProjectView in an observation loop", async () => {
    const r = rig();
    expect(await r.controller.reload()).toBe(true);
    expect(await r.controller.reload()).toBe(true);
    expect(r.effects.filter(effect => effect === "read-arrangement")).toHaveLength(2);
    expect(r.effects).not.toContain("publish-project");
    expect(r.effects).not.toContain("read-project");
  });
});

it.each([true, false])("reads again after a stale edit, never resending it (read succeeds: %s)", async succeeds => {
  const r = rig();
  await r.controller.reload();
  r.effects.length = 0;
  r.invoke(async () => {
    r.effects.push("edit");
    r.replaceSnapshot({ ...page(), revision: 10 });
    return { status: "refused", generation: 2, revision: 10, changed: false, createdIds: [], request: null,
      warnings: [], reload: true, message: "Stale arrangement revision; reload arrangement" };
  });
  if (!succeeds) r.read(async () => { r.effects.push("read-arrangement"); throw new Error("offline"); });
  expect((await r.controller.mutate(page(), operations)).status).toBe("refused");
  expect(r.effects.filter(e => e === "edit" || e === "read-arrangement")).toEqual(["edit", "read-arrangement"]);
  expect(r.controller.state.requiresRefresh).toBe(!succeeds);
  expect(r.controller.state.snapshot?.revision).toBe(succeeds ? 10 : undefined);
  expect(r.controller.state.message).toEqual("The Playlist changed just before your edit, so it wasn’t applied. " +
    (succeeds ? "Try again." : "offline"));
  expect(r.views.slice(-2).map(v => v.busy)).toEqual([true, false]);
  if (succeeds) {
    await r.controller.projectViewChanged(r.publications[0]);
    expect(r.effects.filter(e => e === "read-arrangement")).toHaveLength(1);
  }
});

it.each(["seek", "import", "relink"])("refreshes a stale %s once and offers the right next step", async kind => {
  const r = rig();
  await r.controller.reload();
  r.effects.length = 0;
  const refuse = async () => {
    r.effects.push("send");
    r.replaceSnapshot({ ...page(), revision: 10 });
    return { status: "refused" as const, generation: 2, revision: 10, changed: false, createdIds: [], request: 1,
      warnings: [], reload: true, message: staleArrangement };
  };
  r.seekNative(refuse); r.audioImport(refuse); r.relink(refuse);
  if (kind === "seek") await r.controller.seek(page(), 960);
  else if (kind === "import") await r.controller.importAudio(page(), { track: 11, startTick: 0, name: "Hat", path: "hat.wav" });
  else await r.controller.relinkAudio(page(), 1, "hat.wav");
  expect(r.effects.filter(e => e === "send" || e === "read-arrangement")).toEqual(["send", "read-arrangement"]);
  expect(r.controller.state.busy).toBe(false);
  expect(r.controller.state.message).toEqual(kind === "seek" ? "The Playlist just changed. Try again."
    : kind === "import" ? "The Playlist changed while the sound was loading, so it wasn’t added. Drop it again."
    : "The Playlist changed while the sound was loading. Choose the file again.");
});

describe("Make unique through the playlist publication ticket", () => {
  const makeUnique = [{ kind: "makeUnique", clip: 12 }] as const;
  const at = { generation: 2, revision: 9 };
  async function clonedRig(retarget = 20) {
    const r = rig(); r.replaceSnapshot(page(0, 1, [12]));
    expect(await r.controller.reload()).toBe(true);
    r.effects.length = 0;
    let revision = 10;
    r.invoke(async ops => {
      expect(ops).toEqual(makeUnique);
      r.effects.push("native-clone");
      const response = page(0, 1, [12]);
      const [clip] = response.clips;
      response.clips = [{ ...clip, content: { type: "pattern", pattern: retarget, offsetTick: 0, lengthTicks: 240 } }];
      r.replaceSnapshot({ ...response, revision });
      r.sources(async () => ({ generation: 2, arrangementRevision: revision,
        patterns: [{ id: 7, name: "Clip source", revision: 1, steps: 16 }, { id: 8, name: "Other", revision: 1, steps: 4 },
          { id: 20, name: "Clip source", revision: 1, steps: 16 }] }));
      return { status: "applied", generation: 2, revision, changed: true, createdIds: [20], reload: false,
        message: null, request: null, warnings: [] };
    });
    return { ...r, selected: (base: PatternsView, target: number) => { revision++; return r.selectNormally(base, target); } };
  }

  it("keeps Save behind the held clone selection and publishes only the completed edit", async () => {
    const r = await clonedRig();
    const started = deferred<void>(), release = deferred<void>();
    r.select(async (base, target) => {
      expect(target).toBe(20); expect(base.arrangementRevision).toBe(10);
      r.effects.push("selection-started"); started.resolve(); await release.promise;
      r.effects.push("selection-applied"); return r.selected(base, target);
    });
    const work = r.controller.mutate(at, makeUnique);
    expect(await Promise.race([started.promise.then(() => "select"), work.then(() => "published-before-select")])).toBe("select");
    const finish = beginProjectTransition(); cleanups.push(finish);
    const saved = settleProjectEdits().then(ok => { r.effects.push("save"); return ok; });
    expect(r.controller.unsettled()).toBe(true);
    expect(r.effects).not.toContain("publish-project"); expect(r.effects).not.toContain("save");
    release.resolve(); expect((await work).status).toBe("applied"); expect(await saved).toBe(true);
    expect(r.effects.filter(e => ["native-clone", "selection-started", "selection-applied", "publish-project", "save"].includes(e)))
      .toEqual(["native-clone", "selection-started", "selection-applied", "publish-project", "save"]);
    expect(r.controller.state.snapshot?.revision).toBe(11);
  });

  it.each(["without", "with"] as const)("keeps the accepted clone recoverable %s an earlier Save attempt", async waiting => {
    const r = await clonedRig();
    r.select(async base => ({ status: "refused", state: base, reason: "engineBusy", message: "selection refused",
      settlement: { recordingDisarmed: false, waiting: false } }));
    expect(await r.controller.mutate(at, makeUnique)).toEqual({ status: "unpublished", native: "applied", message: "selection refused" });
    expect(r.controller.state.requiresRefresh).toBe(true);
    if (waiting === "with") expect(await settleProjectEdits()).toBe(false);
    expect((await r.controller.mutate(at, makeUnique)).status).toBe("blocked");
    expect(r.effects.filter(e => e === "native-clone")).toHaveLength(1);
    expect(await r.controller.reload()).toBe(true);
    expect(r.controller.state.snapshot?.clips[0].content).toMatchObject({ pattern: 20 });
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it("never selects an acknowledgement ID absent from the captured clip's new source relation", async () => {
    const r = await clonedRig(7);
    r.select(async () => { r.effects.push("wrong-selection"); throw new Error("unexpected selection"); });
    expect((await r.controller.mutate(at, makeUnique)).status).toBe("unpublished");
    expect(r.effects).not.toContain("wrong-selection");
    expect(r.effects.filter(e => e === "native-clone")).toHaveLength(1);
    expect(r.controller.state.snapshot?.clips[0].content).toMatchObject({ pattern: 7 });
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(r.publications).toHaveLength(1);
  });

  it("retires a held source-selection reply when the project is replaced", async () => {
    const r = await clonedRig();
    const started = deferred<void>(), selection = deferred<Awaited<ReturnType<PlaylistAdapter["selectPattern"]>>>();
    r.select(async () => { started.resolve(); return selection.promise; });
    const work = r.controller.mutate(at, makeUnique);
    expect(await Promise.race([started.promise.then(() => "select"), work.then(() => "finished")])).toBe("select");
    r.current(false); r.controller.retire();
    selection.reject(new Error("old selection reply"));
    expect((await work).status).toBe("stale");
    expect(r.controller.state.snapshot).toBeNull();
    expect(r.controller.state.requiresRefresh).toBe(false);
    expect(r.effects).not.toContain("publish-project");
  });
});

it("continues arranging reads while a modal blocks seek", async () => {
  const r = rig();
  r.seekBlocked(true);
  expect(await r.controller.reload()).toBe(true);
  expect(r.effects).toContain("read-arrangement");
  await r.controller.seek(page(), 960);
  expect(r.effects).not.toContain("native-seek");
});

it("seeks without mutation, history, project reads or unsaved settlement", async () => {
  const r = rig(); await r.controller.reload(); r.effects.length = 0;
  expect(await r.controller.seek(page(), 960)).toBe(0xffff_ffff_ffff_ffffn);
  expect(r.effects).toEqual(["native-seek", "publish-controller"]);
  expect(r.controller.unsettled()).toBe(false);
  expect(await r.controller.settle()).toBe(true);
  r.blocked(true); await r.controller.seek(page(), 960);
  expect(r.effects).toEqual(["native-seek", "publish-controller"]);
  r.blocked(false); r.current(false); await r.controller.seek(page(), 960);
  expect(r.effects).toEqual(["native-seek", "publish-controller"]);
});

for (const stale of ["replacement", "retirement", "modal"] as const) it(`drops queued seek after ${stale}`, async () => {
  const r = rig(); await r.controller.reload();
  const gate = deferred<void>();
  r.readQueue(async command => { await gate.promise; return command(); });
  const pending = r.controller.seek(page(), 960);
  if (stale === "replacement") r.current(false);
  else if (stale === "modal") r.seekBlocked(true);
  else r.controller.retire();
  gate.resolve(); await pending;
  expect(r.effects).not.toContain("native-seek");
});
it("reports native refusal and failed IPC without unsaved work", async () => {
  const r = rig(); await r.controller.reload();
  r.seekNative(async () => ({ status: "refused", message: "Pattern mode" }));
  await r.controller.seek(page(), 960);
  expect(r.controller.state.message).toBe("Pattern mode");
  expect(r.controller.unsettled()).toBe(false);
  r.seekNative(async () => { throw new Error("queue full"); });
  await r.controller.seek(page(), 960);
  expect(r.controller.state.message).toBe("queue full");
  expect(r.controller.unsettled()).toBe(false);
});

it.each(["0", "01", "18446744073709551616"])("does not return an invalid native seek ID %s", async seekId => {
  const r = rig(); await r.controller.reload();
  r.seekNative(async () => ({ status: "admitted", generation: 2, revision: 9, seekId }));
  expect(await r.controller.seek(page(), 960)).toBeUndefined();
  expect(r.controller.state.message).toBe("Invalid native seek acknowledgement");
  expect(r.controller.unsettled()).toBe(false);
});

it("refuses a stale revision before admitting a seek", async () => {
  const r = rig(); await r.controller.reload();
  await r.controller.seek({ generation: 2, revision: 8 }, 960);
  expect(r.effects).not.toContain("native-seek");
});

describe("playlist audio admission and publication", () => {
  const input = { track: 11, startTick: 960, name: "Break", path: "/qa/Break.wav" };
  const applied: ArrangementReply = { status: "applied", generation: 2, revision: 10,
    request: 1, createdIds: [20, 21], changed: true, reload: false, message: null, warnings: [] };
  const cancelled: ArrangementReply = { ...applied, status: "refused", revision: 9, changed: false,
    createdIds: [], message: "Media preparation failed: Cancelled", reload: true };

  it("reuses the canonical import observation only for its own adopted view", async () => {
    const r = rig(true);
    await r.controller.reload();
    r.audioImport(async () => {
      await nextTask();
      r.replaceSnapshot({ ...page(0, 1, [21]), revision: 10 });
      return applied;
    });
    expect((await r.controller.importAudio(page(), input)).status).toBe("applied");
    await nextTask();
    r.effects.length = 0;
    await r.controller.projectViewChanged(r.publications[0]);
    expect(r.effects).not.toContain("read-arrangement");
    await r.controller.reload();
    expect(r.effects).toContain("read-arrangement");
  });

  it.each([true, false])("keeps the import pending until its own reply when ticket cancellation returns %s", async accepted => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<number>();
    const calls: number[] = [];
    await r.controller.reload();
    const before = r.controller.state.snapshot!;
    r.audioImport((_stamp, _input, ticket) => { invoked.resolve(ticket); return decode.promise; });
    r.cancelAudio(async ticket => { calls.push(ticket); return accepted; });
    const result = r.controller.importAudio(before, input);
    const ticket = await invoked.promise;
    expect(Number.isSafeInteger(ticket) && ticket > 0).toBe(true);
    await r.controller.cancelMedia();
    expect(calls).toEqual([ticket]);
    expect(r.controller.state).toMatchObject({ snapshot: before, media: "import", cancelRequested: true });
    expect(r.controller.unsettled()).toBe(true);
    decode.resolve(cancelled);
    expect(await result).toEqual({ status: "cancelled", reply: cancelled });
    expect(r.controller.state).toMatchObject({ snapshot: before, media: null, cancelRequested: false,
      cancelledMedia: "import", message: null, requiresRefresh: false });
    expect(r.effects).not.toContain("publish-project");
    expect(await r.controller.settleMedia()).toBe(true);
  });

  it("keeps refresh guidance when a cancelled reply reports a newer revision", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<void>();
    await r.controller.reload();
    const snapshot = r.controller.state.snapshot!;
    r.audioImport(() => { invoked.resolve(); return decode.promise; });
    r.cancelAudio(async () => true);
    const result = r.controller.importAudio(snapshot, input);
    await invoked.promise;
    await r.controller.cancelMedia();
    const reply = { ...cancelled, revision: snapshot.revision + 1 };
    decode.resolve(reply);
    expect(await result).toEqual({ status: "cancelled", reply });
    expect(r.controller.state).toMatchObject({ snapshot, cancelledMedia: "import", requiresRefresh: true,
      message: expect.stringMatching(/refresh the playlist/i) });
    expect(await r.controller.settleMedia()).toBe(false);
  });

  it.each([
    { cancelRequested: false, message: "Older or cancelled media request" },
    { cancelRequested: true, message: "Decode failed" },
  ])("shows a refusal with reason '$message' when user cancel is $cancelRequested", async ({ cancelRequested, message }) => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<void>();
    await r.controller.reload();
    r.audioImport(() => { invoked.resolve(); return decode.promise; });
    r.cancelAudio(async () => true);
    const result = r.controller.importAudio(r.controller.state.snapshot!, input);
    await invoked.promise;
    if (cancelRequested) await r.controller.cancelMedia();
    const reply = { ...cancelled, message };
    decode.resolve(reply);
    expect(await result).toEqual({ status: "refused", reply });
    expect(r.controller.state).toMatchObject({ cancelledMedia: null, message, requiresRefresh: false });
  });

  it("keeps the relinked waveform version when Undo changes a knob", async () => {
    const r = rig();
    await r.controller.reload();
    r.relink(async () => {
      r.replaceSnapshot({ ...page(), revision: 10 });
      return { ...applied, createdIds: [] };
    });
    expect((await r.controller.relinkAudio(page(), 20, "/qa/other.wav")).status).toBe("applied");
    expect(r.controller.state.waveformVersions.get(20)).toBe(1);
    const changed = { ...r.publications.at(-1)! };
    const result = await dispatchGlobalHistory(origin, false, {
      isCurrent: () => true, blocked: () => false, settle: async () => true,
      stamp: () => ({ generation: 2, revision: 10 }),
      invoke: async () => ({ status: "applied", generation: 2, revision: 11, effect: { kind: "project" } }),
      ordered: command => runHistoryLane(origin, command, {
        enqueueMutation: fn => r.queue.enqueue(fn, true), current: () => true,
        publishArrangement: r.controller.publishHistory,
        readView: async () => changed,
        readPatterns: async () => { throw new Error("unexpected pattern read"); },
        adopt: view => r.publications.push(view),
        invalidate: () => { throw new Error("unexpected note refresh"); },
      }),
    });
    expect(result.status).toBe("applied");
    expect(r.publications.at(-1)).toBe(changed);
    await r.controller.projectViewChanged(changed);
    expect(r.controller.state.waveformVersions.get(20)).toBe(1);
  });

  it("invalidates waveform bytes when Undo rereads an earlier relink", async () => {
    const r = rig();
    await r.controller.reload();
    r.relink(async () => {
      r.replaceSnapshot({ ...page(), revision: 10 });
      return { ...applied, createdIds: [] };
    });
    expect((await r.controller.relinkAudio(page(), 20, "/qa/other.wav")).status).toBe("applied");
    expect(r.controller.state.waveformVersions.get(20)).toBe(1);
    r.replaceSnapshot({ ...page(), revision: 11 });
    await r.controller.publishHistory(origin, { generation: 2, revision: 10 }, {
      status: "applied", generation: 2, revision: 11, effect: { kind: "arrangement" },
    }, () => true);
    expect(r.controller.state.waveformVersions.get(20)).toBe(2);
  });

  it("allows retrying cancellation after the live cancel command rejects", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<number>();
    const attempts: number[] = [];
    await r.controller.reload();
    r.audioImport((_stamp, _input, ticket) => { invoked.resolve(ticket); return decode.promise; });
    r.cancelAudio(async ticket => {
      attempts.push(ticket);
      if (attempts.length === 1) throw new Error("Lost connection");
      return true;
    });
    const result = r.controller.importAudio(r.controller.state.snapshot!, input);
    const ticket = await invoked.promise;
    await r.controller.cancelMedia();
    expect(r.controller.state).toMatchObject({ media: "import", cancelRequested: false });
    await r.controller.cancelMedia();
    expect(attempts).toEqual([ticket, ticket]);
    decode.resolve(cancelled);
    expect(await result).toEqual({ status: "cancelled", reply: cancelled });
  });

  it.each(["unsettled", "stale", "project replaced"] as const)("handles pre-send cancellation when %s", async status => {
    const r = rig();
    const settlement = deferred<boolean>();
    const settling = deferred<void>();
    let imports = 0;
    await r.controller.reload();
    const snapshot = r.controller.state.snapshot!;
    cleanups.push(registerSettlement(() => { settling.resolve(); return settlement.promise; }));
    r.audioImport(async () => { imports++; return applied; });
    r.cancelAudio(async () => false);
    const result = r.controller.importAudio(snapshot, input);
    await settling.promise;
    await r.controller.cancelMedia();
    if (status === "stale") {
      r.replaceSnapshot({ ...page(), revision: snapshot.revision + 1 });
      await r.controller.reload();
    } else if (status === "project replaced") {
      r.replaceProject({ ...page(), generation: snapshot.generation + 1, revision: 0 });
      expect(await r.controller.reload()).toBe(true);
    }
    settlement.resolve(status !== "unsettled");
    expect(await result).toEqual({ status: "cancelled" });
    expect(imports).toBe(0);
    expect(r.controller.state).toMatchObject({ media: null, cancelledMedia: status === "project replaced" ? null : "import", message: null });
  });

  it("keeps a native-published edit when cancellation loses the race", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<number>();
    const calls: number[] = [];
    await r.controller.reload();
    r.audioImport((_stamp, _input, ticket) => { invoked.resolve(ticket); return decode.promise; });
    r.cancelAudio(async ticket => { calls.push(ticket); return false; });
    const result = r.controller.importAudio(r.controller.state.snapshot!, input);
    const ticket = await invoked.promise;
    r.replaceSnapshot({ ...page(), revision: 10 });
    await r.controller.cancelMedia();
    decode.resolve(applied);
    expect(await result).toEqual({ status: "applied", reply: applied });
    const after = r.controller.state;
    await r.controller.cancelMedia();
    expect(calls).toEqual([ticket]);
    expect(r.controller.state).toBe(after);
    expect(after).toMatchObject({ snapshot: { revision: 10 }, media: null, cancelledMedia: null, message: null });
    expect(r.effects.filter(effect => effect === "publish-project")).toHaveLength(1);
  });

  it("sends one cancel for two requests, even before the import command starts", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<number>();
    const ack = deferred<boolean>();
    const commands: [string, number][] = [];
    await r.controller.reload();
    r.audioImport((_stamp, _input, ticket) => { commands.push(["import", ticket]); invoked.resolve(ticket); return decode.promise; });
    r.cancelAudio(ticket => { commands.push(["cancel", ticket]); return ack.promise; });
    const result = r.controller.importAudio(r.controller.state.snapshot!, input);
    const first = r.controller.cancelMedia();
    const second = r.controller.cancelMedia();
    const ticket = await invoked.promise;
    expect(commands).toEqual([["cancel", ticket], ["import", ticket]]);
    ack.resolve(false);
    await Promise.all([first, second]);
    await r.controller.cancelMedia();
    expect(commands).toEqual([["cancel", ticket], ["import", ticket]]);
    decode.resolve({ ...cancelled, message: "Media ticket cancelled" });
    expect((await result).status).toBe("cancelled");
  });

  it("ignores a retired import and a late cancel rejection while the next project is importing", async () => {
    const r = rig();
    const oldReply = deferred<ArrangementReply>();
    const oldInvoked = deferred<void>();
    const oldCancel = deferred<boolean>();
    const nextReply = deferred<ArrangementReply>();
    const nextCancel = deferred<boolean>();
    const cancelCalls: number[] = [];
    await r.controller.reload();
    r.audioImport(() => { oldInvoked.resolve(); return oldReply.promise; });
    r.cancelAudio(ticket => { cancelCalls.push(ticket); return oldCancel.promise; });
    const old = r.controller.importAudio(r.controller.state.snapshot!, input);
    await oldInvoked.promise;
    const cancellingOld = r.controller.cancelMedia();
    r.current(false);
    r.controller.retire();
    r.controller.replaceMedia();
    expect(await r.controller.settleMedia()).toBe(true);
    r.current(true);
    await r.controller.reload();
    r.audioImport(() => nextReply.promise);
    r.cancelAudio(ticket => { cancelCalls.push(ticket); return nextCancel.promise; });
    const next = r.controller.importAudio(r.controller.state.snapshot!, input);
    const cancellingNext = r.controller.cancelMedia();
    const state = r.controller.state;
    oldReply.resolve(cancelled);
    oldCancel.reject(new Error("Lost connection"));
    expect(await old).toEqual({ status: "stale" });
    await cancellingOld;
    expect(r.controller.state).toBe(state);
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[0]).not.toBe(cancelCalls[1]);
    nextCancel.resolve(true);
    nextReply.resolve(cancelled);
    await cancellingNext;
    expect((await next).status).toBe("cancelled");
  });

  it("admits only one decode, keeps Save waiting and publishes the accepted project", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    await r.controller.reload();
    r.audioImport(() => { r.effects.push("native-import"); return decode.promise; });
    const first = r.controller.importAudio(r.controller.state.snapshot!, input);
    expect(r.controller.state.media).toBe("import");
    const duplicate = r.controller.importAudio(r.controller.state.snapshot!, input);
    expect(await Promise.race([duplicate, Promise.resolve("pending")])).toEqual({ status: "blocked" });
    const settled = r.controller.settleMedia();
    await Promise.resolve();
    expect(await Promise.race([settled, Promise.resolve("pending")])).toBe("pending");
    r.replaceSnapshot({ ...page(), revision: 10 });
    decode.resolve(applied);
    expect(await first).toEqual({ status: "applied", reply: applied });
    expect(await settled).toBe(true);
    expect(r.effects.filter(effect => effect === "native-import" || effect === "publish-project")).toEqual(["native-import", "publish-project"]);
    expect(r.controller.state.media).toBeNull();
  });

  it("keeps the previous snapshot and settles after a refused decode", async () => {
    const r = rig();
    await r.controller.reload();
    const snapshot = r.controller.state.snapshot!;
    r.audioImport(async () => ({ ...applied, status: "refused", revision: 9, createdIds: [], changed: false,
      reload: true, message: "Decode failed" }));
    expect((await r.controller.importAudio(snapshot, input)).status).toBe("refused");
    expect(r.controller.state).toMatchObject({ snapshot, media: null, requiresRefresh: false, message: "Decode failed" });
    expect(r.effects).not.toContain("publish-project");
    expect(await r.controller.settleMedia()).toBe(true);
  });

  it("discards an old acknowledgement after replacement without delaying the new project", async () => {
    const r = rig();
    const decode = deferred<ArrangementReply>();
    const invoked = deferred<void>();
    await r.controller.reload();
    r.audioImport(() => { invoked.resolve(); return decode.promise; });
    const first = r.controller.importAudio(r.controller.state.snapshot!, input);
    await invoked.promise;
    r.current(false);
    r.controller.retire();
    r.controller.retireMedia();
    expect(await r.controller.settleMedia()).toBe(true);
    decode.resolve(applied);
    expect(await first).toEqual({ status: "stale" });
    expect(r.controller.state.snapshot).toBeNull();
    expect(r.effects).not.toContain("publish-project");
  });
});

describe("authoritative pattern clip publications", () => {
  const at = { generation: 2, revision: 9 };
  const initial = page(0, 3, [12, 13, 14]);
  const prior = initial.clips[1];
  const moved = { ...prior, startTick: 9600 };
  const move = { kind: "move", clip: prior.id, track: 11, startTick: moved.startTick } as const;
  const view = { generation: 2, pattern: { id: 8, steps: 4 }, channels: [], patternRevision: 1, notesRevision: 1 } as unknown as ProjectView;
  const patch = { baseGeneration: 2, baseRevision: 9, previousTotal: 3, total: 3,
    rows: [{ index: 1, previousId: 13 as number | null, replacement: moved as typeof moved | null }],
    view, warnings: [], pendingRequests: [], songError: null };
  const applied = { ...at, revision: 10, status: "applied", changed: true, request: null, createdIds: [],
    message: null, warnings: [], reload: false, patch } satisfies ArrangementReply;
  async function ready() {
    const r = rig(true);
    r.replaceSnapshot(initial);
    await r.controller.reload();
    r.effects.length = 0;
    r.sources(async () => { throw new Error("unexpected pattern list"); });
    return r;
  }

  it.each(["move", "resize", "createClip", "deleteClip"] as const)("publishes %s with zero follow-up reads", async kind => {
    const r = await ready();
    const before = r.controller.state.snapshot!;
    const content = { type: "pattern", pattern: 7, offsetTick: 0, lengthTicks: 480 } as const;
    const created = { ...prior, content, id: 40 };
    const resized = { ...prior, content };
    const op: ArrangementOperation = kind === "move" ? move : kind === "resize" ? { kind, clip: 13, startTick: prior.startTick, content }
      : kind === "createClip" ? { kind, name: created.name, track: 11, startTick: created.startTick, muted: false, content }
        : { kind, clip: 13 };
    const rows = kind === "createClip" ? [{ index: 3, previousId: null, replacement: created }]
      : [{ index: 1, previousId: 13, replacement: kind === "deleteClip" ? null : kind === "resize" ? resized : moved }];
    const expected = kind === "createClip" ? [...initial.clips, created] : kind === "deleteClip" ? [initial.clips[0], initial.clips[2]]
      : [initial.clips[0], kind === "move" ? moved : resized, initial.clips[2]];
    r.invoke(async () => ({ ...applied, createdIds: kind === "createClip" ? [40] : [], patch: { ...patch, total: expected.length, rows } }));
    expect((await r.controller.mutate(at, [op])).status).toBe("applied");
    expect(r.publications).toHaveLength(1);
    await r.controller.projectViewChanged(r.publications[0]);
    expect(r.controller.state.snapshot).toMatchObject({ revision: 10, total: expected.length, clips: expected });
    expect(r.controller.state.snapshot!.clips[0]).toBe(before.clips[0]);
    expect(before.clips).toEqual(initial.clips);
    expect(r.effects.filter(e => e.startsWith("read-"))).toEqual([]);
  });

  const sharedFaults = ["missing", "gap", "old base", "generation", "wrong project", "count", "wrong row",
    "unknown source", "multiple", "duplicate insertion", "changed ID", "unknown track", "wrong total"];
  for (const history of [false, true]) {
    const faults = [...sharedFaults, ...(history ? ["wrong effect", "index out of range"] : ["other edit", "non-tail create", "resize offset", "resize length"])];
    it.each(faults)(`rereads all state instead of applying a ${history ? "history" : "command"} patch with %s`, async fault => {
      const r = await ready();
      const canonical = { ...page(0, 2, [17, 18]), revision: 12 };
      r.replaceSnapshot(canonical);
      r.sources(async () => ({ generation: 2, arrangementRevision: 12, patterns: [
        { id: 7, name: "Clip source", revision: 1, steps: 16 }, { id: 8, name: "Other", revision: 1, steps: 4 }] }));
      const reply = structuredClone(applied);
      let operation: ArrangementOperation = move;
      const row = reply.patch.rows[0];
      const ids: number[] = [];
      switch (fault) {
        case "gap": reply.revision++; break;
        case "old base": reply.patch.baseRevision--; break;
        case "generation": reply.patch.baseGeneration++; break;
        case "wrong project": reply.patch.view.generation++; break;
        case "count": reply.patch.previousTotal++; break;
        case "wrong total": reply.patch.total++; break;
        case "wrong row": row.index = 0; break;
        case "multiple": reply.patch.rows.push(row); break;
        case "other edit": row.replacement!.startTick++; break;
        case "changed ID": row.replacement!.id = 40; break;
        case "unknown track":
          row.replacement!.track = 999;
          operation = { ...move, track: 999 };
          break;
        case "unknown source":
        case "index out of range":
        case "duplicate insertion":
        case "non-tail create": {
          const content = { type: "pattern", pattern: fault === "unknown source" ? 999 : 7, offsetTick: 0, lengthTicks: 480 } as const;
          const created = { ...prior, content, id: fault === "duplicate insertion" ? 12 : 40 };
          row.index = fault === "index out of range" ? 4 : fault === "non-tail create" ? 1 : 3;
          row.previousId = null;
          row.replacement = created;
          reply.patch.total = 4;
          ids.push(created.id);
          operation = { kind: "createClip", track: 11, name: created.name, startTick: created.startTick, muted: false, content };
          break;
        }
        case "resize offset":
        case "resize length": {
          const content = { type: "pattern", pattern: 7, offsetTick: 0, lengthTicks: 480 } as const;
          row.replacement = { ...prior, content: { ...content, offsetTick: fault === "resize offset" ? 1 : 0,
            lengthTicks: fault === "resize length" ? 960 : 480 } };
          operation = { kind: "resize", clip: prior.id, startTick: prior.startTick, content };
          break;
        }
      }
      const resultPatch = fault === "missing" ? undefined : reply.patch;
      if (history) {
        expect(await r.controller.publishHistory(origin, at, {
          status: "applied", generation: 2, revision: reply.revision, patch: resultPatch,
          effect: fault === "wrong effect" ? { kind: "notes", pattern: 7 } : { kind: "arrangement" },
        }, () => true)).toBe(true);
      } else {
        r.invoke(async () => ({ ...reply, createdIds: ids, patch: resultPatch }));
        expect((await r.controller.mutate(at, [operation])).status).toBe("applied");
      }
      expect(r.effects.filter(e => e.startsWith("read-"))).toEqual(["read-arrangement", "read-project"]);
      expect(r.controller.state.snapshot).toMatchObject(canonical);
      expect(r.views.some(v => v.snapshot?.revision === 10)).toBe(false);
    });
  }

  it("reuses the stamped view only until another project observation supersedes it", async () => {
    const r = await ready();
    expect(r.controller.historyStamp(view)).toBeNull();
    r.invoke(async () => applied);
    await r.controller.mutate(at, [move]);
    const published = r.publications[0];
    await r.controller.projectViewChanged(published);
    expect(r.controller.historyStamp(published)).toEqual({ generation: 2, revision: 10 });
    expect(r.controller.historyStamp({ ...published })).toBeNull();
    r.controller.retire();
    expect(r.controller.historyStamp(published)).toBeNull();
  });

  it.each(["missed", "duplicate", "reordered", "absent"])("recovers %s history from the complete native state", async fault => {
    const r = await ready();
    r.invoke(async () => applied);
    await r.controller.mutate(at, [move]);
    const canonical = { ...page(0, 2, [17, 18]), revision: 13 };
    r.replaceSnapshot(canonical);
    r.sources(async () => ({ generation: 2, arrangementRevision: 13, patterns: [
      { id: 7, name: "Clip source", revision: 1, steps: 16 }, { id: 8, name: "Other", revision: 1, steps: 4 }] }));
    const revision = fault === "missed" ? 13 : fault === "duplicate" ? 10 : fault === "reordered" ? 9 : 11;
    const baseRevision = revision - 1;
    const ok = await r.controller.publishHistory(origin, { generation: 2, revision: baseRevision }, {
      status: "applied", effect: { kind: "arrangement" }, generation: 2, revision,
      patch: fault === "absent" ? undefined : { ...patch, baseRevision },
    }, () => true);
    expect(ok).toBe(true);
    expect(r.controller.state.snapshot).toMatchObject(canonical);
    expect(r.effects.filter(e => e.startsWith("read-"))).toEqual(["read-arrangement", "read-project"]);
    expect(r.publications).toHaveLength(2);
    expect(r.views.filter(v => v.snapshot?.revision === 13).every(v => v.snapshot?.clips[0].id === 17)).toBe(true);
  });

  it("rereads instead of deleting the wrong row on an otherwise current history reply", async () => {
    const r = await ready();
    const canonical = { ...page(0, 2, [12, 13]), revision: 10 };
    r.replaceSnapshot(canonical);
    r.sources(async () => ({ generation: 2, arrangementRevision: 10, patterns: [
      { id: 7, name: "Clip source", revision: 1, steps: 16 }, { id: 8, name: "Other", revision: 1, steps: 4 }] }));
    await r.controller.publishHistory(origin, at, {
      status: "applied", effect: { kind: "arrangement" }, generation: 2, revision: 10,
      patch: { ...patch, total: 2, rows: [{ index: 1, previousId: 14, replacement: null }] },
    }, () => true);
    expect(r.controller.state.snapshot).toMatchObject(canonical);
    expect(r.effects.filter(e => e.startsWith("read-"))).toEqual(["read-arrangement", "read-project"]);
  });

  it("never adopts a delayed history observation across project replacement", async () => {
    const r = await ready();
    const held = deferred<ArrangementPage>();
    r.read(() => held.promise);
    const result = r.controller.publishHistory(origin, at, {
      status: "applied", effect: { kind: "arrangement" }, generation: 2, revision: 10,
    }, () => true);
    expect(r.controller.state.busy).toBe(true);
    r.replaceProject({ ...page(), generation: 3, revision: 0 });
    held.resolve({ ...initial, revision: 10 });
    expect(await result).toBe(false);
    expect(r.publications).toHaveLength(0);
    expect(r.controller.state.snapshot).toBeNull();
  });

  it("blocks further edits and Save if the history fallback cannot observe the result", async () => {
    const r = await ready();
    await expect(r.controller.publishHistory(origin, at, {
      status: "applied", effect: { kind: "arrangement" }, generation: 2, revision: 10,
    }, () => true)).rejects.toThrow("unexpected pattern list");
    expect(r.controller.state.requiresRefresh).toBe(true);
    expect(await r.controller.settle()).toBe(false);
    expect((await r.controller.mutate(at, [move])).status).toBe("blocked");
    expect(r.publications).toHaveLength(0);
  });

  it("uses the settled history stamp for Undo and Redo with no reads after admission", async () => {
    const r = await ready();
    const order: string[] = [];
    for (const redo of [false, true]) {
      const base = redo ? 10 : 9;
      const row = { index: 1, previousId: redo ? null : 13, replacement: redo ? prior : null };
      const result = await dispatchGlobalHistory(origin, redo, {
        isCurrent: () => true, blocked: () => false,
        settle: async () => { await nextTask(); order.push("settled"); return true; },
        ordered: command => runHistoryLane(origin, command, {
          enqueueMutation: fn => r.queue.enqueue(fn, true), current: () => true,
          publishArrangement: r.controller.publishHistory,
          readView: async () => { throw new Error("unexpected project read"); },
          readPatterns: async () => { throw new Error("unexpected pattern read"); },
          adopt: () => { throw new Error("duplicate adoption"); }, invalidate: () => { throw new Error("note history"); },
        }),
        stamp: () => { order.push("stamp"); return { ...at, revision: base }; },
        invoke: async (_, undo) => {
          order.push(undo ? "undo" : "redo");
          return { ...at, revision: base + 1, status: "applied", effect: { kind: "arrangement" },
            patch: { ...patch, baseRevision: base, previousTotal: redo ? 2 : 3, total: redo ? 3 : 2, rows: [row] } };
        },
      });
      expect(result.status).toBe("applied");
      await r.controller.projectViewChanged(r.publications.at(-1)!);
      expect(r.controller.state.snapshot?.clips.map(c => c.id)).toEqual(redo ? [12, 13, 14] : [12, 14]);
    }
    expect(order).toEqual(["settled", "stamp", "undo", "settled", "stamp", "redo"]);
    expect(r.publications).toHaveLength(2);
    expect(r.effects.filter(e => e.startsWith("read-"))).toEqual([]);
  });
});

describe("audio inspector follow-up", () => {
  const initial = { type: "audio" as const, asset: 21, sourceStart: 10, sourceEnd: 1010, reverse: false, gain: 1, fadeIn: 0, fadeOut: 0 };
  const at = { generation: 2, revision: 9 };
  const row = { ...page(0, 1, [12]).clips[0], content: initial };
  const gain = { field: "gain", value: 1.5 } as const;
  const fade = { field: "fadeIn", value: 120 } as const;
  const reply = (revision: number, message?: string): ArrangementReply => ({
    ...at, revision, request: null, status: message ? "refused" : "applied", changed: !message,
    reload: !!message, message: message ?? null, createdIds: [], warnings: [],
  });

  async function held() {
    const r = rig();
    const update = (revision: number, clips: ArrangementPage["clips"]) => r.replaceSnapshot({
      ...page(), revision, total: clips.length, clips,
    });
    update(9, [row]);
    await r.controller.reload();
    const first = deferred<ArrangementReply>(), second = deferred<ArrangementReply>();
    const started = deferred<void>(), following = deferred<void>();
    const sent: { stamp: ArrangementStamp; batch: readonly ArrangementOperation[] }[] = [];
    r.invoke((batch, stamp) => {
      sent.push({ batch, stamp });
      if (sent.length === 1) { started.resolve(); return first.promise; }
      following.resolve();
      return second.promise;
    });
    const result = r.controller.adjustAudio(at, 12, gain);
    await started.promise;
    return { ...r, update, first, second, following, sent, result };
  }

  it("merges the latest slider fields on the accepted clip while Save waits for both edits", async () => {
    const r = await held();
    expect(r.controller.canFollowAudio(at, 12)).toBe(true);
    expect(r.controller.canFollowAudio(at, 13)).toBe(false);
    expect(r.controller.canFollowAudio({ ...at, generation: 3 }, 12)).toBe(false);
    expect((await r.controller.mutate(at, operations)).status).toBe("blocked");
    expect((await r.controller.adjustAudio(at, 13, fade)).status).toBe("stale");
    const next = r.controller.adjustAudio(at, 12, fade);
    expect(r.controller.adjustAudio(at, 12, { ...fade, value: 180 })).toBe(next);
    expect(r.controller.adjustAudio(at, 12, { field: "fadeOut", value: 95 })).toBe(next);
    const finish = beginProjectTransition();
    cleanups.push(finish);
    let saved = false;
    const saving = settleProjectEdits().then(ok => { saved = true; return ok; });
    const accepted = { ...row, startTick: 240, content: { ...initial, gain: 1.5, reverse: true } };
    r.update(10, [accepted]);
    r.first.resolve(reply(10));
    await r.following.promise;
    expect(saved).toBe(false);
    expect(r.controller.state.busy).toBe(true);
    expect(r.controller.canFollowAudio(at, 12)).toBe(false);
    const content = { ...accepted.content, fadeIn: 180, fadeOut: 95 };
    expect(r.sent[1]).toEqual({ stamp: { generation: 2, revision: 10 },
      batch: [{ kind: "resize", clip: 12, startTick: 240, content }] });
    r.update(11, [{ ...accepted, content }]);
    r.second.resolve(reply(11));
    expect((await r.result).status).toBe("applied");
    const follow = await next;
    expect(follow.status).toBe("applied");
    expect(await saving).toBe(true);
    expect(r.sent).toHaveLength(2);
    expect(r.controller.unsettled()).toBe(false);
    expect(r.controller.state.snapshot?.clips[0].content).toEqual(content);
  });

  it("closes the follow-up slot when a single slider edit settles", async () => {
    const r = await held();
    r.update(10, [{ ...row, content: { ...initial, gain: 1.5 } }]);
    r.first.resolve(reply(10));
    expect((await r.result).status).toBe("applied");
    expect(r.controller.canFollowAudio(at, 12)).toBe(false);
  });

  it("publishes every accepted step with the held snapshots of that clip, then forgets them on reload", async () => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    const second = r.controller.adjustAudio(start, 12, fade);
    const saved = { ...row, content: { ...initial, gain: 1.5 } };
    r.update(10, [saved]);
    const changes: boolean[] = [];
    const publish = r.adapter.changed;
    r.adapter.changed = state => {
      if (state.snapshot !== start) changes.push(r.controller.canFollowAudio(start, 12));
      publish(state);
    };
    r.first.resolve(reply(10));
    await r.following.promise;
    expect(changes).toEqual([true]);
    const middle = r.controller.state.snapshot!;
    expect(r.controller.canFollowAudio(middle, 12)).toBe(true);
    expect(r.controller.canFollowAudio(start, 13)).toBe(false);
    const third = r.controller.adjustAudio(start, 12, { field: "fadeOut", value: 900 });
    expect(third).not.toBe(second);
    const savedFade = { ...saved, content: { ...saved.content, fadeIn: 120 } };
    r.update(11, [savedFade]);
    const last = deferred<ArrangementReply>();
    const started = deferred<void>();
    r.invoke((batch, stamp) => {
      r.sent.push({ batch, stamp });
      started.resolve();
      return last.promise;
    });
    let settled = false;
    const saving = r.controller.settle().then(ok => { settled = true; return ok; });
    r.second.resolve(reply(11));
    await started.promise;
    expect(settled).toBe(false);
    expect(r.controller.canFollowAudio(middle, 12)).toBe(true);
    expect(r.sent[2]).toMatchObject({ stamp: { revision: 11 }, batch: [{ content: { gain: 1.5, fadeIn: 120, fadeOut: 900 } }] });
    r.update(12, [{ ...savedFade, content: { ...savedFade.content, fadeOut: 900 } }]);
    last.resolve(reply(12));
    expect(await saving).toBe(true);
    expect(await second).toMatchObject({ status: "applied", reply: { revision: 11 } });
    expect(await third).toMatchObject({ status: "applied", reply: { revision: 12 } });
    expect(r.controller.canFollowAudio(start, 12)).toBe(true);
    expect(r.controller.canFollowAudio(middle, 12)).toBe(true);
    await r.controller.reload();
    expect(r.controller.canFollowAudio(start, 12)).toBe(false);
    expect(r.controller.canFollowAudio(middle, 12)).toBe(false);
  });

  it("does not extend the held slider across a newer unrelated readback", async () => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    const queued = r.controller.adjustAudio(start, 12, fade);
    r.update(11, [row]);
    r.first.resolve(reply(10));
    r.second.resolve(reply(11));
    expect((await queued).status).toBe("stale");
    expect(r.controller.canFollowAudio(start, 12)).toBe(false);
    expect(r.sent).toHaveLength(1);
    expect(r.controller.state.message).toBe(staleNotice);
    expect(await r.controller.settle()).toBe(false);
    expect(await r.controller.settle()).toBe(true);
  });

  it("accepts a held draft released after the first save settled", async () => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    const saved = { ...row, content: { ...initial, gain: gain.value } };
    r.update(10, [saved]);
    r.first.resolve(reply(10));
    await r.result;
    const second = r.controller.adjustAudio(start, 12, fade);
    expect(r.controller.canFollowAudio(start, 12)).toBe(true);
    await Promise.race([r.following.promise, second]);
    expect(r.sent[1]).toMatchObject({ stamp: { revision: 10 }, batch: [{ content: { gain: 1.5, fadeIn: 120 } }] });
    r.update(11, [{ ...saved, content: { ...saved.content, fadeIn: fade.value } }]);
    r.second.resolve(reply(11));
    expect((await second).status).toBe("applied");
    expect(r.controller.canFollowAudio(start, 12)).toBe(true);
  });

  it("retires the held snapshot on a refusal without a reload or queued edit", async () => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    r.first.resolve({ ...reply(9, "Gain refused"), reload: false });
    expect((await r.result).status).toBe("refused");
    expect(r.controller.state.snapshot).toEqual(start);
    expect(r.controller.state.snapshot).not.toBe(start);
    expect(r.controller.canFollowAudio(start, 12)).toBe(false);
  });

  it("reports a stale follow-up to Save once if the clip disappeared", async () => {
    const r = await held();
    const later = r.controller.adjustAudio(at, 12, fade);
    r.update(10, []);
    r.first.resolve(reply(10));
    expect((await later).status).toBe("stale");
    expect(await r.controller.settle()).toBe(false);
    expect(await r.controller.settle()).toBe(true);
  });

  it.each([true, false])("clears the stale notice only when every refused field is replaced (all: %s)", async all => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    const out = { field: "fadeOut", value: 30 } as const;
    const second = r.controller.adjustAudio(start, 12, fade);
    r.controller.adjustAudio(start, 12, out);
    const saved = { ...row, content: { ...initial, gain: gain.value } };
    r.update(10, [saved]);
    r.first.resolve(reply(10));
    await r.following.promise;
    const third = r.controller.adjustAudio(start, 12, { ...fade, value: 180 });
    if (all) r.controller.adjustAudio(start, 12, { ...out, value: 60 });
    r.update(11, [saved]);
    r.invoke(async () => {
      r.update(12, [{ ...saved, content: { ...saved.content, fadeIn: 180, fadeOut: all ? 60 : 0 } }]);
      return reply(12);
    });
    r.second.resolve(reply(11, staleArrangement));
    expect((await second).status).toBe("refused");
    expect((await third).status).toBe("applied");
    await r.result;
    expect(r.controller.state.message).toBe(all ? null : staleNotice);
  });

  it("keeps a second refusal visible to Save even if the third submitted change succeeds", async () => {
    const r = await held();
    const start = r.controller.state.snapshot!;
    const second = r.controller.adjustAudio(start, 12, fade);
    const saved = { ...row, content: { ...initial, gain: 1.5 } };
    r.update(10, [saved]);
    r.first.resolve(reply(10));
    await r.following.promise;
    const third = r.controller.adjustAudio(start, 12, { field: "fadeOut", value: 95 });
    expect(third).not.toBe(second);
    r.invoke(async (batch, stamp) => {
      r.sent.push({ batch, stamp });
      r.update(11, [{ ...saved, content: { ...saved.content, fadeOut: 95 } }]);
      return reply(11);
    });
    r.second.resolve(reply(10, "Fade refused"));
    expect(await second).toMatchObject({ status: "refused" });
    expect(await third).toMatchObject({ status: "applied" });
    expect(r.sent[2].batch).toMatchObject([{ content: { gain: 1.5, fadeIn: 0, fadeOut: 95 } }]);
    expect(r.controller.state.message).toBe("Fade refused");
    expect(r.controller.canFollowAudio(start, 12)).toBe(false);
    expect(await r.controller.settle()).toBe(false);
    expect(await r.controller.settle()).toBe(true);
  });

  it("reports a refused follow-up exactly once after a successful first edit", async () => {
    const r = await held();
    const next = r.controller.adjustAudio(at, 12, fade);
    r.update(10, [{ ...row, content: { ...initial, gain: 1.5 } }]);
    r.first.resolve(reply(10));
    r.second.resolve({ ...reply(10, "Fade refused"), reload: false });
    expect((await r.result).status).toBe("applied");
    expect((await next).status).toBe("refused");
    expect(await r.controller.settle()).toBe(false);
    expect(await r.controller.settle()).toBe(true);
  });

  it("drops the follow-up if the queue returns a stale first result even with the same project open", async () => {
    const r = await held();
    const next = r.controller.adjustAudio(at, 12, fade);
    // The edit loses its origin check at acknowledgement, before the queue returns to the caller.
    const current = r.adapter.current;
    r.adapter.current = () => { r.adapter.current = current; return false; };
    r.first.resolve(reply(10));
    r.second.resolve(reply(11));
    expect((await r.result).status).toBe("stale");
    expect((await next).status).toBe("stale");
    expect(r.sent).toHaveLength(1);
  });

  const staleNotice = "The Playlist changed just before your edit, so it wasn’t applied. Try again.";

  it.each(["First refused", staleArrangement])("applies the newer slider value after %s", async reason => {
    const r = await held();
    const next = r.controller.adjustAudio(at, 12, fade);
    const heldFadeOut = r.controller.state.snapshot!;
    const accepted = { ...row, content: { ...initial, sourceEnd: 70, gain: 0.75 } };
    r.update(10, [accepted]);
    const before = r.views.length;
    r.first.resolve(reply(10, reason));
    await r.following.promise;
    expect(r.controller.state.busy).toBe(true);
    expect(r.views.slice(before).every(state => state.busy)).toBe(true);
    expect(r.controller.canFollowAudio(heldFadeOut, 12)).toBe(false);
    expect(r.controller.canFollowAudio(r.controller.state.snapshot!, 12)).toBe(false);
    const content = { ...accepted.content, fadeIn: 60 };
    expect(r.sent[1]).toEqual({ stamp: { generation: 2, revision: 10 },
      batch: [{ kind: "resize", clip: 12, startTick: row.startTick, content }] });
    r.update(11, [{ ...accepted, content }]);
    r.second.resolve(reply(11));
    expect((await r.result).status).toBe("refused");
    expect(await next).toMatchObject({ status: "applied" });
    expect(r.controller.canFollowAudio(heldFadeOut, 12)).toBe(false);
    expect(r.controller.state).toMatchObject({ busy: false, message: reason === staleArrangement ? staleNotice : reason, requiresRefresh: false });
    expect(await settleProjectEdits()).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  });

  it.each([true, false])("a newer Gain clears stale Gain only after success (applied: %s)", async applied => {
    const r = await held();
    const next = r.controller.adjustAudio(at, 12, { field: "gain", value: 1.2 });
    r.update(10, [row]);
    r.first.resolve(reply(10, staleArrangement));
    await r.following.promise;
    expect(r.sent.map(s => s.batch)).toMatchObject([
      [{ content: { gain: 1.5 } }], [{ content: { gain: 1.2 } }],
    ]);
    if (applied) r.update(11, [{ ...row, content: { ...initial, gain: 1.2 } }]);
    r.second.resolve(applied ? reply(11) : reply(10, "Gain refused"));
    expect((await r.result).status).toBe("refused");
    expect((await next).status).toBe(applied ? "applied" : "refused");
    expect(r.controller.state.message).toBe(applied ? null : staleNotice + " Gain refused");
    expect(r.controller.state.snapshot?.clips[0].content).toMatchObject({ gain: applied ? 1.2 : 1 });
  });

  it.each(["removed", "replaced", "unpublished", "duplicate"])("does not send a %s follow-up", async reason => {
    const r = await held();
    const next = r.controller.adjustAudio(at, 12, reason === "duplicate" ? gain : fade);
    if (reason === "replaced") r.replaceProject({ ...page(0, 1, [12]), generation: 3, revision: 0 });
    else if (reason === "unpublished") r.read(async () => { throw new Error("Read failed"); });
    else r.update(10, reason === "removed" ? [] : [{ ...row, content: { ...initial, gain: 1.5 } }]);
    r.first.resolve(reply(10));
    await r.result;
    expect((await next).status).toBe(reason === "duplicate" ? "blocked" : "stale");
    expect(r.sent).toHaveLength(1);
    expect(r.controller.canFollowAudio(at, 12)).toBe(false);
    if (reason === "replaced") expect(r.controller.state.message).toBeNull();
    if (reason === "unpublished") expect(r.controller.state.requiresRefresh).toBe(true);
  });
});
