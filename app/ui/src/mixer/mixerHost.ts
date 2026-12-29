import type { ArrangementStamp } from "../api/arrangement";
import type { MixerEdit, MixerEditReply, MixerInsertDetail, MixerInsertReply, MixerInsertTarget, MixerSnapshot } from "../api/mixer";
import { errorText, type ProjectView } from "../api/project";
import type { ProjectContextValue, ProjectStamp } from "../project/context";
import { bindMixerSnapshot, type MixerBinding } from "./mixerBinding";
import { FaderPreview, type FaderRelease, type FaderTarget } from "./faderPreview";
import { targetKey, type MixerCommand, type MixerError, type MixerTrack, type ParamTarget } from "./mixerModel";

/** One explicit rack click. Track is the stable ID, absent for Master. */
export type MixerTarget = Readonly<{ generation: number; track?: number }>;

type OpenInsert = Readonly<{ nodeId: string; slotId: string; detail: MixerInsertDetail | null }>;
export type MixerInsertAction =
  | { kind: "setInsert"; params: readonly number[] }
  | { kind: "applyPreset"; preset: string };

type MixerHostState = Readonly<{
  binding: MixerBinding | null;
  selectedId: string | null;
  pending: boolean;
  error: MixerError | null;
  insert: OpenInsert | null;
}>;

type MixerHostAdapter = Readonly<{
  openingChannel?: number | null;
  revealSelected?: () => void;
  stamp: () => ProjectStamp;
  blocked: () => boolean;
  replacing: () => boolean;
  runFor: ProjectContextValue["runFor"];
  readProject: () => Promise<ProjectView>;
  readMixer: () => Promise<MixerSnapshot>;
  readInsert: (target: MixerInsertTarget) => Promise<MixerInsertReply>;
  live: (target: FaderTarget, value: number | null) => Promise<void>;
  release: (target: FaderTarget, value: number) => Promise<MixerEditReply>;
  edit: (stamp: ArrangementStamp, edit: MixerEdit) => Promise<MixerEditReply>;
  clearClip?: (nodeId: string) => void;
}>;

const EMPTY: MixerHostState = { binding: null, selectedId: null, pending: false, error: null, insert: null };

function sameStamp(a: ArrangementStamp | undefined, b: ArrangementStamp): boolean {
  return a?.generation === b.generation && a.revision === b.revision;
}

/** Lock the controlled strips while a write settles, preserving their lazy route getters. */
export function mixerHostControls(binding: MixerBinding, pending: boolean): MixerBinding["props"] {
  if (!pending) return binding.props;
  const lock = <Track extends MixerTrack>(track: Track): Track => Object.create(
    Object.getPrototypeOf(track),
    { ...Object.getOwnPropertyDescriptors(track), pending: { value: true, enumerable: true } },
  );
  return { ...binding.props, tracks: binding.props.tracks.map(lock), master: lock(binding.props.master) };
}

/** Owns mixer UI request identities. The project owns the only mutation lane. */
export function createMixerHost(initialAdapter: MixerHostAdapter) {
  let adapter = initialAdapter;
  let state = EMPTY;
  let active = false;
  let epoch = 0;
  let observed: ProjectView | null = null;
  let ownView: ProjectView | null = null;
  let read: object | null = null;
  let readAgain = false;
  let releaseFloor = 0;
  let pendingTrack: MixerTarget | null = null;
  const subscribers = new Set<() => void>();
  const gestures = new Map<string, { target: ParamTarget; stamp: ArrangementStamp | null }>();

  async function sendLive(target: FaderTarget, value: number | null) {
    try { await adapter.live(target, value); }
    catch (error) {
      // A missed move can leave the preceding frame held past release.
      if (value !== null) await sendLive(target, null);
      if (active && state.binding?.stamp.generation === target.generation) {
        update({ error: { nodeId: null, message: errorText(error) } });
      }
    }
  }
  const faders = new FaderPreview(sendLive);

  function update(fields: Partial<MixerHostState>) {
    state = { ...state, ...fields };
    for (const notify of subscribers) notify();
  }

  function still(origin: ProjectStamp, atEpoch: number): boolean {
    if (!active || epoch !== atEpoch || adapter.replacing()) return false;
    const current = adapter.stamp();
    return origin.generation === current.generation && origin.replacements === current.replacements;
  }

  function invalidateGestures() {
    for (const gesture of gestures.values()) if (gesture.target.kind === "send") gesture.stamp = null;
  }

  function cancelHolds() {
    for (const { target, stamp } of gestures.values()) {
      const track = state.binding?.resolveTrack(target.nodeId);
      if (stamp && track !== undefined && target.kind !== "send") {
        void faders.cancel({ generation: stamp.generation, track, field: target.kind });
      }
    }
    gestures.clear();
  }

  function reset() {
    epoch++;
    observed = ownView = null;
    read = null;
    readAgain = false;
    pendingTrack = null;
  }

  function retire() {
    cancelHolds();
    reset();
    if (active && state !== EMPTY) {
      state = EMPTY;
      for (const notify of subscribers) notify();
    }
  }

  async function openChecked(owner: OpenInsert, target: MixerInsertTarget) {
    const origin = adapter.stamp();
    const atEpoch = epoch;
    const current = () => still(origin, atEpoch) && state.insert === owner && sameStamp(state.binding?.stamp, target);
    if (!current() || origin.generation !== target.generation) return;
    try {
      const reply = await adapter.readInsert(target);
      if (!current()) return;
      if (reply.status === "applied") update({ insert: { ...owner, detail: reply.detail } });
      else {
        update({ insert: null, error: { nodeId: owner.nodeId, message: reply.message } });
        publish(reply.state, origin.generation);
      }
    } catch (error) {
      if (current()) update({ insert: null, error: { nodeId: owner.nodeId, message: errorText(error) } });
    }
  }

  // Only consecutive releases from this host preserve routes, sends and insert banks.
  function acceptsStamp(base: ArrangementStamp) {
    const at = state.binding?.stamp;
    return at?.generation === base.generation && base.revision >= releaseFloor && base.revision <= at.revision;
  }

  function publish(snapshot: MixerSnapshot, generation: number, error = state.error, released = false): boolean {
    const before = state.binding;
    if (snapshot.generation !== generation || (before && snapshot.revision < before.stamp.revision)) return false;
    if (sameStamp(before?.stamp, snapshot)) {
      if (error !== state.error) update({ error });
      return true;
    }
    const binding = bindMixerSnapshot(snapshot);
    const onlyRelease = released && before && snapshot.revision === before.stamp.revision + 1;
    if (!onlyRelease) {
      releaseFloor = snapshot.revision;
      invalidateGestures();
    }
    for (const [key, gesture] of gestures) {
      if (!binding.ownsParamTarget(gesture.target)) {
        const track = before?.resolveTrack(gesture.target.nodeId);
        if (gesture.stamp && track !== undefined && gesture.target.kind !== "send") {
          faders.drop({ generation, track, field: gesture.target.kind });
        }
        gestures.delete(key);
      }
    }
    const previousInsert = state.insert;
    const reopened = previousInsert && binding.translate({
      type: "openInsert", nodeId: previousInsert.nodeId, slotId: previousInsert.slotId,
    });
    // translate resolves both opaque IDs against the current generation and track.
    const checked = onlyRelease && previousInsert?.detail && acceptsStamp(previousInsert.detail);
    const insert = previousInsert && reopened?.kind === "openInsert" ? (checked ? previousInsert : { ...previousInsert }) : null;
    let selectedId = state.selectedId && binding.resolveTrack(state.selectedId) !== undefined
      ? state.selectedId : binding.props.master.id;
    // The opening channel only supplies the initial selection. Later clicks use requestTrack.
    if (!before && initialAdapter.openingChannel != null) {
      const destination = snapshot.mixer.sources.find(({ source }) => source.channel === initialAdapter.openingChannel)?.destination;
      if (destination !== undefined) {
        selectedId = binding.props.tracks.find(({ id }) => binding.resolveTrack(id) === destination)?.id ?? selectedId;
      }
    }
    update({ binding, selectedId, insert, error });
    if (!checked && insert && reopened?.kind === "openInsert") void openChecked(insert, reopened.target);
    return true;
  }

  function selectStrip(nodeId: string) {
    pendingTrack = null;
    if (state.selectedId !== nodeId) update({ selectedId: nodeId, insert: null, error: null });
  }

  function selectKnownTrack(target: MixerTarget): boolean {
    const { binding, selectedId } = state;
    if (!binding) return false;
    const strip = target.track === undefined ? binding.props.master
      : binding.props.tracks.find(({ id }) => binding.resolveTrack(id) === target.track);
    if (!strip) return false;
    if (strip.id === selectedId) adapter.revealSelected?.();
    else selectStrip(strip.id);
    return true;
  }

  function requestTrack(target: MixerTarget) {
    if (!active || adapter.replacing() || target.generation !== adapter.stamp().generation) return;
    pendingTrack = null;
    if (selectKnownTrack(target)) return;
    pendingTrack = target;
    void refresh();
  }

  async function refresh(): Promise<void> {
    if (!active || !observed || adapter.replacing()) return;
    if (read) { readAgain = true; return; }
    const identity = {};
    read = identity;
    const origin = adapter.stamp();
    const atEpoch = epoch;
    const before = state.binding;
    if (!before && state.error) update({ error: null });
    try {
      const snapshot = await adapter.readMixer();
      if (read === identity && !readAgain && still(origin, atEpoch)) {
        publish(snapshot, origin.generation, state.error?.nodeId === null ? null : state.error);
        // A newer edit may already have published the requested track.
        if (pendingTrack) selectKnownTrack(pendingTrack);
      }
    } catch (error) {
      if (read === identity && !readAgain && still(origin, atEpoch) && state.binding === before) {
        update({ error: { nodeId: null, message: errorText(error) } });
      }
    } finally {
      if (read === identity) {
        read = null;
        // A click during a read schedules a newer one. Only the final read
        // consumes the request, even on an unchanged stamp or a failed read.
        if (readAgain) { readAgain = false; void refresh(); }
        else pendingTrack = null;
      }
    }
  }

  function observe(view: ProjectView | null) {
    if (!active || observed === view) return;
    if (observed && observed.generation !== view?.generation) retire();
    observed = view;
    const synced = ownView === view;
    ownView = null;
    if (!synced) {
      // ProjectView has no arrangement revision. A peer view may have advanced history.
      invalidateGestures();
      void refresh();
    }
  }

  const stale = "The mixer changed. Try again.";
  async function submit(nodeId: string, base: ArrangementStamp, action: MixerEdit | FaderRelease, owner?: OpenInsert): Promise<boolean> {
    const release = action.kind === "release";
    if ((!release && state.pending) || adapter.blocked() || !acceptsStamp(base)) return false;
    const refusal = release ? (action.target.field === "level"
      ? "The level didn't change. Try again." : "The pan didn't change. Try again.") : "";
    const origin = adapter.stamp();
    const atEpoch = epoch;
    const current = () => still(origin, atEpoch);
    if (!current() || origin.generation !== base.generation) return false;
    let accepted = false;
    update(release ? { error: null } : { pending: true, error: null });
    try {
      const ran = await adapter.runFor(origin, async (generation) => {
        let reconciled = false;
        if (release && action.before) await action.before;
        const binding = state.binding;
        const present = binding?.resolveTrack(nodeId) !== undefined;
        const valid = release ? present : acceptsStamp(base);
        if (!release && !valid && current()) update({ error: { nodeId, message: stale } });
        if (current() && binding && generation === base.generation && valid && (!owner || state.insert === owner)) {
          try {
            const reply = release
              ? await adapter.release(action.target, action.value)
              : await adapter.edit(binding.stamp, action);
            if (release) action.answered = true;
            let error: MixerError | null = null;
            if (reply.status === "refused") {
              if (release) {
                if (reply.state.mixer.tracks.some(t => t.id === action.target.track)) error = { nodeId, message: refusal };
              } else error = { nodeId, message: sameStamp(binding.stamp, reply.state) ? reply.message : stale };
            }
            reconciled = current() && publish(reply.state, base.generation, error, release && reply.changed);
            accepted = reconciled && reply.status === "applied";
          } catch (error) {
            if (current()) update({ error: { nodeId, message: refusal || errorText(error) } });
          }
        }
        // runFor requires a ProjectView result even for a local cancellation at the front of its lane.
        // Publish the fresh view through runFor once, including after a native refusal.
        try {
          const view = await adapter.readProject();
          if (current() && reconciled && view.generation === base.generation) ownView = view;
          return view;
        } catch (error) {
          if (current() && !state.error) update({ error: { nodeId, message: errorText(error) } });
          throw error;
        }
      });
      return ran && accepted && current();
    } catch (error) {
      if (current()) update({ error: { nodeId, message: refusal || errorText(error) } });
      return false;
    } finally {
      if (!release && active && epoch === atEpoch) update({ pending: false });
    }
  }

  function command(command: MixerCommand): void | Promise<boolean> {
    const binding = state.binding;
    const blocked = !active || !binding || adapter.blocked() || adapter.stamp().generation !== binding.stamp.generation;
    if (command.type === "param") {
      const key = targetKey(command.target);
      if (command.target.kind !== "send") {
        const track = binding?.resolveTrack(command.target.nodeId);
        if (!binding || track === undefined) return;
        const target = { generation: binding.stamp.generation, track, field: command.target.kind };
        const gesture = gestures.get(key);
        if (command.phase === "live") {
          if (!gesture) gestures.set(key, { target: command.target, stamp: blocked ? null : binding.stamp });
          if (!blocked && gesture?.stamp !== null) faders.move(target, command.value);
          return;
        }
        gestures.delete(key);
        if (command.phase === "cancel" || blocked || gesture?.stamp === null) {
          void faders.cancel(target);
          return;
        }
        return faders.release(target, command.value, action => submit(command.target.nodeId, binding.stamp, action));
      }
      if (command.phase === "live") {
        if (binding?.ownsParamTarget(command.target) && !gestures.has(key)) {
          gestures.set(key, { target: command.target, stamp: blocked || state.pending ? null : binding.stamp });
        }
        return;
      }
      const gesture = gestures.get(key);
      gestures.delete(key);
      if (command.phase === "cancel" || (gesture && (!gesture.stamp || !acceptsStamp(gesture.stamp)))) return;
    }
    if (blocked) return;
    const intent = binding.translate(command);
    const nodeId = command.type === "param" ? command.target.nodeId : command.nodeId;
    switch (intent.kind) {
      case "ignore": return;
      case "edit": return submit(nodeId, intent.stamp, intent.edit);
      case "select": return selectStrip(intent.nodeId);
      case "clearClip": adapter.clearClip?.(intent.nodeId); return;
      case "refused":
      case "unsupported":
        update({ error: { nodeId: intent.nodeId, message: intent.message } });
        return;
      case "openInsert":
        if (command.type === "openInsert") {
          pendingTrack = null;
          const owner = { nodeId, slotId: command.slotId, detail: null };
          update({ selectedId: nodeId, insert: owner, error: null });
          void openChecked(owner, intent.target);
        }
    }
  }

  function applyInsert(owner: OpenInsert, action: MixerInsertAction): Promise<boolean> {
    if (state.insert !== owner || !owner.detail) return Promise.resolve(false);
    const { track, insert, generation, revision } = owner.detail;
    const edit: MixerEdit = action.kind === "setInsert"
      ? { kind: "setInsert", track, insert, params: [...action.params] }
      : { kind: "applyPreset", track, insert, preset: action.preset };
    return submit(owner.nodeId, { generation, revision }, edit, owner);
  }

  function assignSource(binding: MixerBinding, sourceId: string, destinationId: string): Promise<boolean> {
    if (state.binding !== binding) return Promise.resolve(false);
    const edit = binding.routing.assignmentEdit(sourceId, destinationId);
    return edit ? submit(destinationId, binding.stamp, edit) : Promise.resolve(false);
  }

  function addTrack(binding: MixerBinding): Promise<boolean> {
    if (state.binding !== binding) return Promise.resolve(false);
    return submit(binding.props.master.id, binding.stamp, {
      kind: "createTrack", name: binding.routing.nextTrackName, output: 0,
    });
  }

  return {
    connect(next: Pick<MixerHostAdapter, "stamp" | "runFor" | "clearClip" | "revealSelected">) { adapter = { ...adapter, ...next }; },
    start(snapshot?: MixerSnapshot) {
      active = true;
      if (snapshot) publish(snapshot, adapter.stamp().generation);
    },
    stop() { active = false; cancelHolds(); reset(); state = EMPTY; },
    current: () => state,
    subscribe(notify: () => void) { subscribers.add(notify); return () => { subscribers.delete(notify); }; },
    observe, refresh, requestTrack, acceptsStamp, retire, invalidateGestures, command, applyInsert, assignSource, addTrack,
    closeInsert(owner?: OpenInsert) {
      if (state.insert && (!owner || state.insert === owner)) update({ insert: null });
    },
  };
}
