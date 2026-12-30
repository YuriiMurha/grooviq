// A stand-in for the Tauri shell and the engine, injected into the web build before it loads
// (`page.addInitScript(installMockTauri, seed)`), so Playwright drives the real UI against an
// in-memory session that follows the shell's command contract (app/src-tauri/src/commands.rs,
// project_cmds.rs, project/src/session.rs). Playwright serialises the function, so it must not
// reference anything outside its own body.

import type deviceParams from "../../../tests/fixtures/device-params.json";
import type {
  ArrangementEdit, ArrangementReply, AudioAsset, AutomationTarget, ClipContent, ClipSummary, CommandMap, DeferredCommands,
  Edit, ExportFormat, ExportRequest, HistoryEffect, HistoryHead, HistoryValue, InstrumentParam, IPC_LIMITS, LogEntry, LoopRegion, NewNote,
  Note, NotesAck, NotesEdit, OpenReport, OutputDto, PatternEdit, PatternReply, PatternsView,
  PatternStamp, PlacementDestination, PlacementFailure, PlacementRequest, PlayMode, ProjectView, RecoveryView, RefusalReason, TrimReply, TrimView,
  SamplerAction, SamplerRecipe, SamplerRequest, SamplerReply, SamplerResult, SamplerView,
} from "../src/api/generated/contract";
import type { EventArgs } from "../src/api/ipc";
import type { MixerSnapshot } from "../src/api/mixer";
import type { AudioContent, AutomationContent, CurvePoint, PatternContent } from "../src/api/arrangement";

type AutomationSummary = Extract<ClipSummary["content"], { type: "automation" }>;
// Saved mock projects keep source identity; decoded edit content cannot supply it.
export type MockClipContent = PatternContent | AudioContent |
  (Omit<AutomationContent, "sourceId"> & Pick<AutomationSummary, "sourceId">);

type CommandArgs<K extends keyof CommandMap> = CommandMap[K]["args"];
type CommandReply<K extends keyof CommandMap> = CommandMap[K]["reply"];

/** A file in the mock's file system. */
export type MockFile =
  | { kind: "sample"; seconds?: number; wav?: number[] | null }
  | { kind: "folder" }
  | { kind: "text" }
  | { kind: "project"; project: MockProject };

/** A saved project, as the mock keeps it. */
export interface MockProject {
  name: string;
  bpm: number;
  timeSignature: { beats: number; unit: number };
  channels: MockChannel[];
  mixer?: MixerSnapshot["mixer"];
  /** `nextNoteId`: the id the next note gets (model.rs `Pattern::next_note_id`); never lower than
   * one past the largest id. */
  pattern: { id: number; name: string; steps: number; swing: number; notes: MockNote[]; nextNoteId?: number };
  patterns?: MockProject["pattern"][];
  patternClips?: { id: number; pattern: number }[];
  playMode?: PlayMode;
  arrangement?: { tracks: { id: number; name: string; color: number; mute: boolean }[];
    clips: { id: number; track: number; name: string; startTick: number; muted: boolean;
      content: MockClipContent }[];
    audioAssets: AudioAsset[]; loopRegion: LoopRegion | null };
  /** Embedded fixture WAV bytes keyed by asset ID, independent of the original paths. */
  arrangementMedia?: Record<number, number[]>;
  nextId: number;
  key?: { root: number; scale: string } | null;
}

export interface MockChannel {
  id: number;
  name: string;
  color: number;
  /** The sample's path; `null` for a channel without one. */
  sample: string | null;
  /** The project holds the sample's bytes (every saved sample is embedded). `false`: they are
   * missing from the project file, so the channel shows "Missing" until relinked. */
  embedded?: boolean;
  /** Encoded bytes exist but cannot be decoded. */
  decodeFailed?: boolean;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  sampler: Record<string, number>;
  recipe?: SamplerRecipe;
  /** Sampler unless said otherwise. */
  kind?: "sampler" | "synth";
  synth?: Record<string, number>;
  preset?: string | null;
  choke?: number;
  /** The sample's length in frames (default: its file's seconds at 48 kHz). */
  frames?: number;
}

/** A note. A step hit needs only channel, tick and velocity: the rest defaults to a plain step
 * (length 240, key 60, no slide) and ids are given on load. */
export interface MockNote {
  channel: number;
  tick: number;
  velocity: number;
  id?: number;
  length?: number;
  key?: number;
  slide?: boolean;
}

/** The note delta and both pattern lengths at this point in the shared history. */
interface NoteChange {
  before: MockNote[];
  after: MockNote[];
  stepsBefore: number;
  stepsAfter: number;
  take?: number | null;
  recorded?: boolean;
  order?: number;
}

type SamplerWriteFixture = Omit<Extract<SamplerResult, { kind: "writePlanned" }>, "ticket" | "kind"> & {
  channel: number; mode: "notes" | "steps"; notes: MockNote[]; channels?: MockChannel[];
};

type EditorFixture<K extends "recut" | "settings" | "trim"> = {
  action: Extract<import("../src/api/sampler").SamplerAction, { kind: K }>;
  recipe: SamplerRecipe;
};

export interface MockSeed {
  liveMixer?: boolean;
  /** Exact native replies for one generated sound, scoped to its initial source. */
  samplerEditor?: {
    channel: number; frames: number;
    analysis: {
      filename: string; bpm: number; beats: number; unit: number;
      result: Omit<Extract<SamplerResult, { kind: "analysed" }>, "ticket">;
    };
    cut: EditorFixture<"recut">; settings: EditorFixture<"settings">;
    gestures: {
      recipes: Record<string, SamplerRecipe>;
      steps: Array<{ from: string | null; action: SamplerAction; to: string; affectedNotes: number }>;
    };
    trims: Array<EditorFixture<"trim"> & {
      affectedNotes: number; refusal: string | null; trim: Pick<TrimView, "start" | "end">;
    }>;
    peaks: { start: number; end: number; bins: number; pairs: [number, number][] };
  };
  /** Native write output for the initial project. The browser never derives timing. */
  samplerWrite?: SamplerWriteFixture;
  /** Native platform whose file-drop coordinates the fixture emits. */
  platform?: "macos" | "windows" | "linux";
  audioLog?: LogEntry[];
  outputName?: string;
  holdAudioLog?: boolean;
  holdProjectView?: boolean;
  /** Paths the mock's file system holds. */
  files?: Record<string, MockFile>;
  /** The project the engine holds at start; untitled and empty if absent. */
  project?: MockProject;
  /** An autosave an earlier session left behind. */
  recovery?: (RecoveryView & { project: MockProject }) | null;
  /** How long an export takes, in ms. */
  exportMs?: number;
  /** Pause after the first progress event until releaseExport is called. */
  holdExport?: boolean;
  /** The sampler's parameters (tests/fixtures/device-params.json); the fixture fills it in. */
  samplerParams?: typeof deviceParams.sampler;
  /** The synth's parameters (the same fixture). */
  synthParams?: typeof deviceParams.synth;
  /** The MIDI keyboards plugged in at start, and the ones the person switched off (settings.json). */
  midi?: { inputs: string[]; disabled?: string[] };
  /** Every synth preset's 40 values in SPEC order (tests/fixtures/synth-presets.json). */
  synthPresets?: Record<string, number[]>;
  /** What `autosave_status` reports at start (autosave_notice.rs): autosave off for good in this
   * window, and a failing autosave. Both `null` if absent. */
  autosave?: { disabled?: string | null; failure?: string | null };
}

type InstalledMockSeed = MockSeed & { ipcLimits: typeof IPC_LIMITS };

export function installMockTauri(seed: InstalledMockSeed): void {
  const STEP_TICKS = 240;
  const PPQ = 960;
  const { maxSteps: MAX_STEPS, bpmMin, bpmMax, bpmDefault, exportRateMin, exportRateMax, exportLoopsMax } = seed.ipcLimits;
  const MAX_CHANNELS = 256;
  const INKS = 6;
  const DEFAULT_VELOCITY = 0.8;
  if (!seed.samplerParams?.length) throw new Error("the mock needs the sampler's parameters");
  const PARAMS: [string, number, number, number][] = seed.samplerParams.map((p) => [p.id, p.min, p.max, p.default]);
  const SYNTH_PARAMS: [string, number, number, number][] = (seed.synthParams ?? []).map((p) => [p.id, p.min, p.max, p.default]);
  if (!seed.synthPresets) throw new Error("the mock needs the synth presets");
  const PRESET_VALUES = seed.synthPresets;
  /** All 40 values of a factory preset, by parameter id (`LoadSynthPreset`, Task 7). */
  const presetValues = (name: string) =>
    Object.fromEntries(SYNTH_PARAMS.map(([id], i) => [id, PRESET_VALUES[name][i]]));
  // project/src (Task 6 and 7): presets (grooviq_dsp::synth::PRESETS), ranges, the notes wire format.
  const PRESETS = ["Init", "808 Glide", "Sub Bass", "Reese", "Bell Keys", "Dark Pad", "Pluck", "Trap Lead"];
  const SCALES = [
    "major", "minor", "harmonic_minor", "melodic_minor", "dorian", "phrygian", "lydian", "mixolydian",
    "locrian", "major_pentatonic", "minor_pentatonic", "blues",
  ];
  const MAX_CHOKE = 16;
  const MAX_NOTES = 100_000;
  /** model.rs `MAX_TICKS`: a note starts before it and lasts at most it. */
  const MAX_TICKS = MAX_STEPS * STEP_TICKS;
  /** model.rs `DEFAULT_KEY`: the key a channel's preview plays. */
  const DEFAULT_KEY = 60;
  /** undo.rs `MAX_UNDO` and `MAX_UNDO_NOTES`. */
  const MAX_UNDO = 200;
  const MAX_UNDO_NOTES = 2_000_000;
  const NOTES_MAGIC = 0x314e5147;
  const SILENT_OUTPUT = {
    id: "null",
    name: seed.outputName ?? "Silent (QA mode)",
    kind: "headphones",
    isDefault: true,
    current: true,
    sampleRate: 48000,
  } satisfies OutputDto;

  type Project = MockProject;
  const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const fileName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
  const stem = (path: string) => fileName(path).replace(/\.[^.]+$/, "");
  const extension = (path: string) => {
    const name = fileName(path);
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1) : "";
  };
  /** `.ext` added unless the path ends in it: exactly (a project, session.rs `begin_save`) or in
   * any case (an export, project_cmds.rs `with_extension`). */
  const withExtension = (path: string, ext: string, anyCase: boolean) => {
    const has = anyCase ? extension(path).toLowerCase() === ext : extension(path) === ext;
    return has ? path : `${path}.${ext}`;
  };
  /** Ids for notes without one, and the plain-step defaults (a project as Task 6 loads it). */
  const normalise = (p: Project): Project => {
    let next = Math.max(0, ...p.pattern.notes.map((n) => n.id ?? 0)) + 1;
    p.pattern.notes = p.pattern.notes.map((n) => ({
      id: n.id ?? next++,
      channel: n.channel,
      tick: n.tick,
      length: n.length ?? STEP_TICKS,
      key: n.key ?? 60,
      velocity: n.velocity,
      slide: n.slide ?? false,
    }));
    p.pattern.nextNoteId = Math.max(p.pattern.nextNoteId ?? 1, next);
    for (const { content } of p.arrangement?.clips ?? []) {
      if (content.type === "automation") {
        content.points = content.points.map(point => ({ ...point, value: Math.fround(point.value) }));
      }
    }
    return p;
  };
  const emptyProject = (): Project => ({
    name: "Untitled",
    bpm: bpmDefault,
    timeSignature: { beats: 4, unit: 4 },
    channels: [],
    pattern: { id: 0, name: "Pattern 1", steps: 16, swing: 0, notes: [] },
    nextId: 1,
  });

  type MidiPlayer = { down: Set<number>; held: Set<number>; pedal: boolean };
  type MidiHold = { owners: Set<string>; presses: number[] };
  const midiPlayer = (): MidiPlayer => ({ down: new Set(), held: new Set(), pedal: false });
  const midiPresent = [...new Set(seed.midi?.inputs ?? [])].sort();
  const midiDisabled = [...(seed.midi?.disabled ?? [])];

  // --- The mock's state, readable from the tests as `window.__grooviqMock`. ---
  const files = new Map<string, MockFile>(Object.entries(seed.files ?? {}));
  const calls: { cmd: string; args: unknown; at: number }[] = [];
  let releaseExport: (() => void) | null = null;
  const s = {
    project: normalise(seed.project ? clone(seed.project) : emptyProject()),
    path: null as string | null,
    revision: 0,
    savedRevision: 0,
    autosavedAt: null as number | null,
    recovery: seed.recovery ? clone(seed.recovery) : null,
    /** Backups of overwritten project files, by project path. */
    backups: new Map<string, number>(),
    exitCount: 0,
    pendingInput: false,
    export: null as null | { cancel: boolean },
    /** `held`: a position the test pinned the clock at (`hold`), or null to run in real time. */
    transport: { playing: false, startMs: 0, startTicks: 0, held: null as number | null },
    tone: false,
    previews: new Map<number, boolean>(),
    dialogs: [] as unknown[],
    /** Bumped by every note change (Pattern.revision, starts at 1 on load). */
    notesRevision: 1,
    /** Counts projects (Session::generation): New, Open and Restore move it on. */
    generation: 0,
    recording: false,
    metronome: false,
    /** The channel MIDI plays (`channel_select`). */
    selected: null as number | null,
    midi: {
      present: midiPresent,
      disabled: midiDisabled,
      players: new Map(midiPresent.filter((id) => !midiDisabled.includes(id)).map((id) => [id, midiPlayer()])),
      keys: new Map<number, MidiHold>(),
      // Object identity stands for Controller::channel_instance. Reopening can reuse numeric IDs.
      owed: new Map<MockChannel, Map<number, number[]>>(),
      stalled: false,
    },
    /** Live notes sounding now, "channel:key" -> velocity (`channel_note`). */
    live: new Map<string, number>(),
    /** Live presses handed out and not released yet: press -> "channel:key" (notes_cmds.rs
     * `channel_note`, project_cmds.rs `channel_preview`: a note-on returns its press, a release
     * names it). */
    presses: new Map<number, string>(),
    /** The presses `channel_preview` made, of those. */
    previewPresses: new Set<number>(),
    nextPress: 1,
    /** Notes being recorded, by press: where and how hard they started (recorder.rs pairs a
     * note-off with its own press's note-on). */
    recordOpen: new Map<number, { channel: number; key: number; tick: number; velocity: number; take: number }>(),
    /** The running take's number (engine/src/record.rs): one more after every take ends. */
    take: 0,
    /** Live frames are held back (a stalled stream), as `pauseLive` sets. */
    livePaused: false,
    /** Last engine value per "channel:param", including history and live moves. */
    liveParams: new Map<string, number>(),
    liveTempo: null as number | null,
    dialogCalls: [] as { kind: string; options: unknown }[],
    /** Note changes for undo and redo (undo.rs): the notes and length before and after each. */
    history: { undo: [] as NoteChange[], redo: [] as NoteChange[], notes: 0 },
    /** The saved output (`"default"`: follow the system) and speaker guard (settings.json). */
    audio: { output: "default", guard: true },
    /** What autosave owes the person (autosave_notice.rs `AutosaveStatus`). */
    autosave: { disabled: seed.autosave?.disabled ?? null, failure: seed.autosave?.failure ?? null },
  };

  type History = typeof s.history;
  const emptyHistory = (): History => ({ undo: [], redo: [], notes: 0 });
  type PatternEntry = { pattern: Project["pattern"]; revision: number; history: History };
  const patternBank = new Map<number, PatternEntry>();
  let patternsRevision = 0;
  let historyOrder = 0;
  let arrangementRevision = 0, playlistChangedAt = 0, historySteppedAt = 0;
  type TrimChange = { channel: number; order: number; stamp: string | null;
    before: [number | undefined, number | undefined]; after: [number | undefined, number | undefined] };
  let trimUndo: TrimChange[] = [];
  let trimRedo: TrimChange[] = [];
  type ProjectChange = {
    order: number;
    channel?: number;
    pattern?: number;
    label: string;
    effect?: HistoryEffect;
    value?: (undo: boolean) => HistoryValue;
    removes?: (undo: boolean) => number | undefined;
    apply: (undo: boolean) => void;
  };
  let editUndo: ProjectChange[] = [], editRedo: ProjectChange[] = [];
  type Arrangement = NonNullable<Project["arrangement"]>;
  // Copy clip metadata for edits and history while retaining immutable point data.
  // Save/Open carries explicit source IDs across the JSON round trip.
  const cloneArrangement = ({ clips, ...metadata }: Arrangement): Arrangement => ({
    ...clone(metadata),
    clips: clips.map(clip => ({ ...clip, content: { ...clip.content } })),
  });
  const arrangementIds = (arrangement: Arrangement | undefined) => arrangement ? [
    ...arrangement.tracks.map(track => track.id),
    ...arrangement.audioAssets.map(asset => asset.id),
    ...arrangement.clips.flatMap(({ content, id }) => content.type === "automation"
      ? [id, content.priority, ...(content.sourceId === undefined ? [] : [content.sourceId])] : [id]),
  ] : [];
  type AddedPattern = { initial: Project["pattern"]; dormant?: PatternEntry };
  type AudioSource = { bytes: number[]; data: DataView; rate: number; frames: number; channels: number; fromWorker: boolean };
  type ClipChange = { order: number; patchIndex?: number; before: Arrangement; after: Arrangement; addedPatterns: AddedPattern[];
    media?: { asset: number; before: AudioSource | undefined; after: AudioSource } };
  type ChannelAddition = { order: number; addedChannel: number };
  type ChannelSnapshot = {
    order: number;
    isAddition: boolean;
    channel: MockChannel;
    row: number;
    automation: { row: number; clip: Arrangement["clips"][number] }[];
    notes: Map<number, { row: number; note: MockNote }[]>;
    route?: { row: number; assignment: NonNullable<Project["mixer"]>["sources"][number] };
    strip?: { row: number; track: NonNullable<Project["mixer"]>["tracks"][number] };
  };
  const audioSources = new Map<number, AudioSource>();
  type MediaIntent = { request: number; cancelled: boolean };
  const pendingMedia = new Map<number, MediaIntent>();
  const latestMediaRequests = new Map<number, number>();
  const mediaTickets = new Map<number, MediaIntent>();
  const cancelledMediaTickets = new Set<number>();
  const validMediaTicket = (ticket: number) => Number.isSafeInteger(ticket) && ticket > 0;
  const cancelMediaRequest = (request: number) => {
    for (const [key, intent] of pendingMedia) {
      if (intent.request === request) {
        pendingMedia.delete(key);
        intent.cancelled = true;
        return true;
      }
    }
    return false;
  };
  const cancelMediaTicket = (ticket: number) => {
    if (!validMediaTicket(ticket)) return false;
    const intent = mediaTickets.get(ticket);
    if (intent) {
      intent.cancelled = true;
      return true;
    }
    if (!cancelledMediaTickets.has(ticket)) {
      if (cancelledMediaTickets.size === 64) {
        cancelledMediaTickets.delete(cancelledMediaTickets.values().next().value!);
      }
      cancelledMediaTickets.add(ticket);
    }
    return false;
  };
  let nextMediaRequest = 1;
  type MediaHold = { promise: Promise<boolean>; release: (decode: boolean) => void };
  const mediaReadHolds = new Map<string, MediaHold>();
  const mediaHolds = new Map<string, MediaHold>();
  const mediaPublicationHolds = new Map<string, MediaHold>();
  const waveformHolds = new Map<number, MediaHold>();
  const samplerHolds = new Map<string, MediaHold>();
  const holdMedia = <K,>(holds: Map<K, MediaHold>, key: K) => {
    if (holds.has(key)) throw new Error("Media is already held");
    let release: MediaHold["release"] = () => {};
    const promise = new Promise<boolean>(resolve => { release = resolve; });
    holds.set(key, { promise, release });
  };
  const releaseMedia = <K,>(holds: Map<K, MediaHold>, key: K, decode = true) => {
    holds.get(key)?.release(decode);
    holds.delete(key);
  };
  type WorkspaceChange = ClipChange | ChannelAddition | ChannelSnapshot;
  let arrangementUndo: WorkspaceChange[] = [], arrangementRedo: WorkspaceChange[] = [];
  let workspaceRefusal: string | null = null;
  const workspaceTrace: { command: string; generation: number; revision: number; status: string; effect?: unknown }[] = [];

  const initialisePatterns = () => {
    // Session keeps its structural counter across replacement; generation fences its scope.
    patternBank.clear();
    for (const pattern of s.project.patterns ?? [s.project.pattern]) {
      const normalized = normalise({ ...s.project, pattern: clone(pattern) }).pattern;
      patternBank.set(pattern.id, { pattern: normalized, revision: s.notesRevision, history: emptyHistory() });
    }
    if (!patternBank.has(s.project.pattern.id)) patternBank.set(s.project.pattern.id, { pattern: s.project.pattern, revision: s.notesRevision, history: s.history });
  };
  initialisePatterns();
  const saveActivePattern = () => patternBank.set(s.project.pattern.id, { pattern: s.project.pattern, revision: s.notesRevision, history: s.history });
  const allPatterns = () => { saveActivePattern(); return [...patternBank.values()].map((entry) => clone(entry.pattern)); };

  // --- Events (the event plugin, as @tauri-apps/api/mocks implements it). ---
  const callbacks = new Map<number, (data: unknown) => void>();
  let nextCallback = 1;
  const listeners = new Map<string, number[]>();
  const transformCallback = (cb: (data: unknown) => void, once = false) => {
    const id = nextCallback++;
    callbacks.set(id, (data) => {
      if (once) callbacks.delete(id);
      cb(data);
    });
    return id;
  };
  // Like the shell: `id` is the listener's id (what `listen` returned), which `once` uses to
  // unlisten.
  const emitRaw = (event: string, payload: unknown) => {
    for (const handler of [...(listeners.get(event) ?? [])]) {
      callbacks.get(handler)?.({ event, id: handler, payload });
    }
  };

  const emitEvent = (...[event, payload]: EventArgs) => emitRaw(event, payload);

  // --- The session: the same rules as project/src/session.rs. ---
  const dirty = () => s.revision !== s.savedRevision;
  const changedWithoutPlaylistPages = () => {
    arrangementRevision += 1;
    s.revision += 1;
  };
  const changed = () => {
    changedWithoutPlaylistPages();
    playlistChangedAt = arrangementRevision;
  };
  const markClean = () => {
    s.revision += 1;
    s.savedRevision = s.revision;
    s.autosavedAt = null;
  };
  const displayedTrim = (c: MockChannel) => c.recipe && c.frames
    ? { start: Math.fround(c.recipe.start / c.frames), end: Math.fround(c.recipe.end / c.frames) }
    : { start: c.sampler.start ?? 0, end: c.sampler.end ?? 1 };
  const samplerValues = (c: MockChannel) => c.kind === "synth" ? {} : {
    ...Object.fromEntries(PARAMS.map(([id, , , def]) => [id, c.sampler[id] ?? def])),
    ...displayedTrim(c),
  };
  const synthValues = (c: MockChannel) =>
    c.kind === "synth" ? Object.fromEntries(SYNTH_PARAMS.map(([id, , , def]) => [id, c.synth?.[id] ?? def])) : {};
  /** Global Constraints: a plain step is on a step, a step long, key 60, no slide. */
  const plain = (n: MockNote) => n.tick % STEP_TICKS === 0 && n.length === STEP_TICKS && n.key === 60 && !n.slide;
  const isRoll = (id: number) => s.project.pattern.notes.some((n) => n.channel === id && !plain(n));
  // session.rs: missing = a sample reference without decoded bytes. The path is never opened.
  const missing = (c: MockChannel) => c.sample !== null && (c.embedded === false || c.decodeFailed === true);
  /** A sample file's length (a second unless the file says otherwise). */
  const sampleSeconds = (path: string) => {
    const f = files.get(path);
    return f?.kind === "sample" ? (f.seconds ?? 1) : 1;
  };
  const channelRoute = (mixer: Project["mixer"], id: number) => {
    const mixerTrack = mixer?.sources.find(a => a.source.channel === id)?.destination;
    if (!mixer || !mixerTrack) return {};
    return { mixerTrack, mixerNumber: mixer.tracks.filter(t => t.id !== 0).findIndex(t => t.id === mixerTrack) + 1 };
  };
  const view = (): ProjectView => {
    const p = s.project;
    const anySolo = p.channels.some(c => c.solo);
    const steps = p.pattern.steps;
    const cells: Record<string, (number | null)[]> = {};
    for (const c of p.channels) cells[String(c.id)] = Array(steps).fill(null);
    for (const n of p.pattern.notes) {
      const step = n.tick / STEP_TICKS;
      const row = cells[String(n.channel)];
      if (plain(n) && step < steps && row) row[step] = n.velocity;
    }
    return {
      name: s.path ? stem(s.path) : p.name,
      path: s.path,
      dirty: dirty(),
      bpm: p.bpm,
      timeSignature: { ...p.timeSignature },
      channels: p.channels.map((c) => ({
        id: c.id,
        name: c.name,
        color: c.color,
        ...channelRoute(p.mixer, c.id),
        sampleName: c.sample ? fileName(c.sample) : null,
        sampleNameBasis: c.sample === null ? null : c.embedded === false ? "storedReference" : "availableFile",
        sampleReference: c.sample,
        sampleRevision: c.kind === "synth" ? undefined : [s.generation, c.id, trimIdentities.get(c.id)?.sample ?? 0n].join(":"),
        missing: missing(c),
        stepAudible: !c.mute && (!anySolo || c.solo) && (c.kind === "synth" || (c.sample !== null && !missing(c))),
        // session.rs: the decoded sample's length; none while it is missing.
        sampleFrames: c.sample === null || missing(c) ? null : (c.frames ?? Math.round(48_000 * sampleSeconds(c.sample))),
        volume: c.volume,
        pan: c.pan,
        mute: c.mute,
        solo: c.solo,
        sampler: samplerValues(c),
        kind: c.kind ?? "sampler",
        synth: synthValues(c),
        preset: c.preset ?? null,
        choke: c.choke ?? 0,
        roll: isRoll(c.id),
      })),
      pattern: { id: p.pattern.id, name: p.pattern.name, steps, swing: p.pattern.swing, cells },
      autosavedAt: s.autosavedAt,
      key: p.key ?? null,
      notesRevision: s.notesRevision,
      recording: s.recording,
      canUndo: localNoteChange(s.history, true) !== undefined,
      canRedo: localNoteChange(s.history, false) !== undefined,
      projectCanUndo: noteHistories().some((history) => history.undo.length > 0) || trimUndo.length > 0 || arrangementUndo.length > 0 || editUndo.length > 0,
      projectCanRedo: noteHistories().some((history) => history.redo.length > 0) || trimRedo.length > 0 || arrangementRedo.length > 0 || editRedo.length > 0,
      generation: s.generation,
      patternRevision: patternsRevision,
    };
  };
  const finite = (x: unknown, what: string): number => {
    if (typeof x !== "number" || !Number.isFinite(x)) throw `The ${what} must be a number.`;
    return x;
  };
  const channelIndex = (id: unknown) => {
    const i = s.project.channels.findIndex((c) => c.id === id);
    if (i < 0) throw `There is no channel ${String(id)} in this project.`;
    return i;
  };
  const stepTick = (channel: unknown, step: unknown) => {
    const c = s.project.channels[channelIndex(channel)];
    // session.rs (Task 7): SessionError::RollChannel.
    if (isRoll(c.id)) throw `${c.name} has piano-roll notes. Edit them in the piano roll (F7).`;
    const steps = s.project.pattern.steps;
    const n = Number(step);
    if (!(n >= 0 && n < steps)) throw `Step ${n + 1} is past the end of the pattern (${steps} steps).`;
    return n * STEP_TICKS;
  };
  /** Every note change, from any path, bumps the revision and tells the UI (Task 7). */
  const notesChanged = () => {
    s.notesRevision += 1;
    emitEvent("notes-changed", s.notesRevision);
  };
  /** Changes the pattern; `true` if anything changed. A note change bumps the notes revision
   * and is one step of the undo history (undo.rs). With `take`, it is a note recorded in that
   * take: it joins the take's open step. */
  const editPattern = (change: (p: Project["pattern"]) => void, take: number | null = null) => {
    const before = JSON.stringify(s.project.pattern);
    const notesBefore = JSON.stringify(s.project.pattern.notes);
    const prev = s.project.pattern;
    const next = clone(prev);
    change(next);
    if (JSON.stringify(next) === before) return false;
    s.project.pattern = next;
    if (JSON.stringify(next.notes) !== notesBefore || next.steps !== prev.steps) {
      const step = noteChange(prev, next);
      if (take === null) {
        closeTakes();
        addHistory(step, null);
      } else recordHistory(step, take);
    }
    notesChanged();
    return true;
  };
  const sameNote = (a: MockNote, b: MockNote) =>
    a.channel === b.channel && a.tick === b.tick && a.length === b.length && a.key === b.key &&
    a.velocity === b.velocity && Boolean(a.slide) === Boolean(b.slide);
  /** undo.rs `NoteChange::between`. */
  const noteChange = (old: Project["pattern"], next: Project["pattern"]): NoteChange => {
    const was = new Map(old.notes.map((n) => [n.id, n]));
    const before: MockNote[] = [];
    const after: MockNote[] = [];
    // Notes contain only scalar fields; copy each snapshot without a JSON round trip.
    for (const n of next.notes) {
      const o = was.get(n.id);
      was.delete(n.id);
      if (!o) after.push({ ...n });
      else if (!sameNote(o, n)) {
        before.push({ ...o });
        after.push({ ...n });
      }
    }
    for (const o of was.values()) before.push({ ...o });
    return { before, after, stepsBefore: old.steps, stepsAfter: next.steps };
  };
  const sizeOf = (c: NoteChange) => c.before.length + c.after.length;
  const trimHistory = () => {
    const h = s.history;
    while (h.undo.length > MAX_UNDO || (h.notes > MAX_UNDO_NOTES && h.undo.length > 1)) {
      h.notes -= sizeOf(h.undo.shift()!);
    }
    const histories = [h, ...[...patternBank.entries()].filter(([id]) => id !== s.project.pattern.id).map(([,e]) => e.history)];
    while (histories.reduce((n,h) => n+h.undo.length+h.redo.length,0) > MAX_UNDO || histories.reduce((n,h) => n+h.notes,0) > MAX_UNDO_NOTES) {
      const choices = histories.flatMap((history) => [...history.undo, ...history.redo].map((step) => ({ history, step })));
      choices.sort((a,b) => (a.step.order ?? 0)-(b.step.order ?? 0));
      const oldest=choices[0]; if (!oldest) break;
      const active=oldest.history.undo.includes(oldest.step);
      const list=active ? oldest.history.undo : oldest.history.redo;
      list.splice(list.indexOf(oldest.step),1); oldest.history.notes-=sizeOf(oldest.step);
    }
  };
  /** undo.rs `NoteHistory::close`: every open take step closes. */
  const closeTakes = (h: History = s.history) => {
    for (const c of h.undo) c.take = null;
  };
  const noteHistories = () => [s.history, ...[...patternBank.entries()]
    .filter(([id]) => id !== s.project.pattern.id).map(([, entry]) => entry.history)];
  const pruneWorkspaceHistory = () => {
    const histories = noteHistories();
    while (histories.reduce((count, history) => count + history.undo.length + history.redo.length, 0)
      + trimUndo.length + trimRedo.length + arrangementUndo.length + arrangementRedo.length + editUndo.length + editRedo.length > MAX_UNDO) {
      const note = histories.flatMap((history) => [...history.undo,...history.redo].map((step) => ({ history, step })))
        .sort((a,b) => (a.step.order ?? 0)-(b.step.order ?? 0))[0];
      const trim = [...trimUndo,...trimRedo].sort((a,b) => a.order-b.order)[0];
      const clip = [...arrangementUndo,...arrangementRedo].sort((a,b) => a.order-b.order)[0];
      const edit = [...editUndo, ...editRedo].sort((a, b) => a.order - b.order)[0];
      if (edit && edit.order < Math.min(note?.step.order ?? Infinity, trim?.order ?? Infinity, clip?.order ?? Infinity)) {
        editUndo = editUndo.filter(entry => entry !== edit);
        editRedo = editRedo.filter(entry => entry !== edit);
      } else if (clip && (!note || clip.order < (note.step.order ?? 0)) && (!trim || clip.order < trim.order)) {
        arrangementUndo = arrangementUndo.filter(entry => entry !== clip); arrangementRedo = arrangementRedo.filter(entry => entry !== clip);
      } else if (trim && (!note || trim.order < (note.step.order ?? 0))) {
        trimUndo = trimUndo.filter((entry) => entry !== trim); trimRedo = trimRedo.filter((entry) => entry !== trim);
      } else if (note) {
        const active = note.history.undo.includes(note.step); const list = active ? note.history.undo : note.history.redo;
        list.splice(list.indexOf(note.step),1); note.history.notes -= sizeOf(note.step);
      } else break;
    }
  };
  const clearRedo = (h: History) => {
    for (const change of h.redo) h.notes -= sizeOf(change);
    h.redo = [];
  };
  const clearOtherNoteRedo = () => {
    for (const h of noteHistories()) if (h !== s.history) clearRedo(h);
    arrangementRedo = [];
    trimRedo = [];
    editRedo = [];
  };
  const clearWorkspaceRedo = () => {
    for (const h of noteHistories()) clearRedo(h);
    trimRedo = [];
    arrangementRedo = [];
    editRedo = [];
  };
  const addHistory = (c: NoteChange, take: number | null) => {
    clearWorkspaceRedo();
    c.take = take;
    c.recorded = take !== null;
    c.order = historyOrder++;
    s.history.notes += sizeOf(c);
    s.history.undo.push(c);
    trimHistory(); pruneWorkspaceHistory();
  };
  const recordHistory = (c: NoteChange, take: number) => {
    const h = s.history;
    const open = [...h.undo].reverse().find((step) => step.take === take);
    if (open && c.before.length === 0) {
      let newest = -1;
      for (const n of open.before) newest = Math.max(newest, n.id ?? 0);
      for (const n of open.after) newest = Math.max(newest, n.id ?? 0);
      if (c.after.every((n) => (n.id ?? 0) > newest)) {
        clearOtherNoteRedo();
        open.after.push(...c.after);
        h.notes += sizeOf(c);
        open.stepsAfter = grownSteps(open.stepsAfter, c.after);
        for (const later of h.undo.slice(h.undo.indexOf(open) + 1)) {
          later.stepsBefore = grownSteps(later.stepsBefore, c.after);
          later.stepsAfter = grownSteps(later.stepsAfter, c.after);
        }
        trimHistory(); pruneWorkspaceHistory();
        return;
      }
    }
    addHistory(c, take);
  };
  const localNoteChange = (history: History, undo: boolean) => {
    const change = (undo ? history.undo : history.redo).at(-1);
    if (!change) return undefined;
    const channels = new Set(s.project.channels.map(({ id }) => id));
    return [...change.before, ...change.after].every(note => channels.has(note.channel)) ? change : undefined;
  };
  const stepPatternHistory = (pattern: number, undo: boolean) => {
    saveActivePattern();
    const entry = patternBank.get(pattern);
    if (!entry) throw "Pattern removed";
    const h = entry.history;
    const change = localNoteChange(h, undo);
    if (!change) return false;
    const steps = undo ? change.stepsBefore : change.stepsAfter;
    (undo ? h.undo : h.redo).pop();
    const pat = entry.pattern;
    const [out, put] = undo ? [change.after, change.before] : [change.before, change.after];
    const ids = new Set([...out, ...put].map((note) => note.id));
    pat.notes = [...pat.notes.filter((note) => !ids.has(note.id)), ...clone(put)].sort((a,b) => (a.id ?? 0)-(b.id ?? 0));
    pat.steps = steps;
    for (const history of noteHistories()) closeTakes(history);
    change.take = null;
    (undo ? h.redo : h.undo).push(change);
    if (pattern === s.project.pattern.id) { notesChanged(); entry.revision = s.notesRevision; }
    else entry.revision++;
    changedWithoutPlaylistPages(); historySteppedAt = arrangementRevision; return true;
  };
  const clearHistory = () => {
    s.history.undo = [];
    s.history.redo = [];
    s.history.notes = 0;
  };
  /** model.rs `Pattern::take_note_id`: the pattern's next id, never handed out before (an
   * undone or deleted note's id is not reused). */
  const takeNoteId = (pat: Project["pattern"]) => {
    const id = Math.max(1, pat.nextNoteId ?? 1);
    if (id >= 0xffffffff) throw "This pattern has used up its note ids. Save the project and open it again to renumber its notes.";
    pat.nextNoteId = id + 1;
    return id;
  };
  const noteBase = (pat: Project["pattern"], channel: number, tick: number, velocity: number): MockNote => ({
    id: takeNoteId(pat),
    channel,
    tick,
    length: STEP_TICKS,
    key: 60,
    velocity,
    slide: false,
  });
  /** Grows the pattern to the end of the bar holding the latest end of `touched` (the notes an
   * edit added or moved; never shrinks, at most MAX_STEPS). Notes left past a shortened end do
   * not grow it back (project/src/notes.rs). */
  const grownSteps = (steps: number, touched: MockNote[]) => {
    const { beats, unit } = s.project.timeSignature;
    const barTicks = (beats * 3840) / unit;
    let end = 0;
    for (const n of touched) end = Math.max(end, n.tick + (n.length ?? STEP_TICKS));
    if (end <= steps * STEP_TICKS) return steps;
    return Math.max(steps, Math.min(MAX_STEPS, Math.floor(Math.ceil(end / barTicks) * barTicks / STEP_TICKS)));
  };
  const growToNotes = (pat: Project["pattern"], touched: MockNote[]) => {
    pat.steps = grownSteps(pat.steps, touched);
  };
  /** Clamps a note's values as notes.rs `clamp_note` does; `true` if any changed. */
  const clampNote = (n: MockNote) => {
    const before = JSON.stringify(n);
    n.tick = clamp(Math.trunc(n.tick), 0, MAX_TICKS - 1);
    n.length = clamp(Math.trunc(n.length ?? 1), 1, MAX_TICKS);
    n.key = clamp(Math.trunc(n.key ?? 60), 0, 127);
    n.velocity = clamp(n.velocity, 0, 1);
    n.slide = Boolean(n.slide);
    return JSON.stringify(n) !== before;
  };
  const instrumentParam = (c: MockChannel, param: unknown, value: unknown) => {
    const synth = c.kind === "synth";
    const spec = (synth ? SYNTH_PARAMS : PARAMS).find(([id]) => id === param);
    if (!spec) throw `The ${synth ? "synth" : "sampler"} has no setting called "${String(param)}".`;
    return { spec, value: clamp(finite(value, `${synth ? "synth" : "sampler"} value`), spec[1], spec[2]) };
  };
  // #181 sampler-only capability bookkeeping; no legacy note/history semantics here.
  let trimEpoch = 0n;
  const trimIdentities = new Map<number, { sample: bigint; edit: bigint }>();
  const trimInstances = new WeakMap<MockChannel, bigint>();
  let trimRefusal: string | null = null;
  let trimResponseHold: { promise: Promise<void>; release: () => void } | null = null;
  const invalidateTrim = (channel: number, sample = false) => {
    const state = trimIdentities.get(channel) ?? {sample:0n,edit:0n};
    state.edit = ++trimEpoch;
    if (sample) state.sample = trimEpoch;
    trimIdentities.set(channel,state);
    // The local capability expires, but the ordered inverse can still be reached.
  };
  const trimView = (channel: number): TrimView => {
    const c = s.project.channels[channelIndex(channel)];
    if (c.kind === "synth") throw "Not a sampler channel";
    if (!trimInstances.has(c)) trimInstances.set(c,++trimEpoch);
    const identity = trimIdentities.get(channel) ?? {sample:0n,edit:0n};
    const stamp = `${s.generation}:${trimInstances.get(c)}:${identity.sample}:${identity.edit}`;
    const inverse = [...trimUndo].reverse().find((entry) => entry.channel === channel && entry.stamp === stamp);
    return { stamp, ...displayedTrim(c),
      frames:c.sample === null || missing(c) ? null : c.frames ?? Math.round(48000*sampleSeconds(c.sample)),
      undo:inverse?.stamp === stamp ? String(inverse.order) : null };
  };
  const putTrimPair = (channel: number, pair: TrimChange["before"]) => {
    const c = s.project.channels[channelIndex(channel)];
    for (const [index, key] of ["start", "end"].entries()) {
      const value = pair[index]; if (value === undefined) delete c.sampler[key]; else c.sampler[key] = value;
    }
  };
  const moveTrimHistory = (entry: TrimChange, undo: boolean) => {
    putTrimPair(entry.channel, undo ? entry.before : entry.after);
    invalidateTrim(entry.channel, true); entry.stamp = trimView(entry.channel).stamp;
    if (undo) { trimUndo = trimUndo.filter((item) => item !== entry); trimRedo.push(entry); }
    else { trimRedo = trimRedo.filter((item) => item !== entry); trimUndo.push(entry); }
    trimUndo.sort((a,b) => a.order-b.order); trimRedo.sort((a,b) => b.order-a.order);
    changed();
  };
  const trimMutation = async (channel: number, stamp: string, token?: string): Promise<TrimReply> => {
    let reply: TrimReply;
    try {
      const before = trimView(channel);
      if (before.stamp !== stamp) throw "Sample or trim changed; reload trim";
      if (trimRefusal !== null) { const message=trimRefusal;trimRefusal=null;throw message; }
      const c=s.project.channels[channelIndex(channel)];
      if (token === undefined) {
        if (!before.frames) throw "No decoded sample to repair";
        if (before.start === 0 && before.end === 1) return {status:"applied",state:before,changed:false};
        const original: TrimChange["before"] = [c.sampler.start,c.sampler.end];
        const candidate = clone(s.project); candidate.channels[channelIndex(channel)].sampler = { ...c.sampler, start: 0, end: 1 };
        workspaceAdmit(candidate, false);
        clearWorkspaceRedo();
        putTrimPair(channel, [0,1]); invalidateTrim(channel, true);
        trimUndo.push({ channel, order: historyOrder++, stamp: trimView(channel).stamp, before: original, after: [0,1] });
        trimHistory(); pruneWorkspaceHistory(); changed();
      } else {
        const inverse = trimUndo.find((entry) => entry.channel === channel && String(entry.order) === token && entry.stamp === stamp);
        if (!inverse) throw "Undo reset is no longer available";
        admitTrimInverse(inverse, true, false); moveTrimHistory(inverse, true);
      }
      reply={status:"applied",state:trimView(channel),changed:true};
    } catch (error) {
      let state=null;try {state=trimView(channel);} catch { /* removed target */ }
      reply={status:"refused",state,message:String(error)};
    }
    if (trimResponseHold) await trimResponseHold.promise;
    return reply;
  };

  // Only saved changes go on these stacks. A preview never consumes an order.
  const remember = (entry: Omit<ProjectChange, "order">) => {
    clearWorkspaceRedo();
    editUndo.push({ ...entry, order: historyOrder++ });
    pruneWorkspaceHistory();
  };
  const restoreTempo = (bpm: number) => {
    reanchor();
    s.liveTempo = null;
    s.project.bpm = bpm;
  };
  const paramEdit = (channel: number, inputs: InstrumentParam[], strict: boolean) => {
    if (!inputs.length || inputs.length > 8 || new Set(inputs.map(v => v.param)).size !== inputs.length) {
      throw "Expected one to eight distinct parameters";
    }
    const c = s.project.channels[channelIndex(channel)];
    const instrument = c.kind === "synth" ? "synth" : "sampler";
    const store = instrument === "synth" ? c.synth : c.sampler;
    const changes = inputs.map(({ param, value }) => {
      const checked = instrumentParam(c, param, value);
      if (strict && checked.value !== value) throw "Parameter outside range";
      return { param, before: store?.[param], after: checked.value, fallback: checked.spec[3] };
    }).filter(({ before, after }) => before !== after);
    if (!changes.length) return false;
    const apply = (undo: boolean) => {
      const target = s.project.channels[channelIndex(channel)];
      const bank = instrument === "synth" ? (target.synth ??= {}) : target.sampler;
      for (const { param, before, after, fallback } of changes) {
        const value = undo ? before : after;
        if (value === undefined) delete bank[param]; else bank[param] = value;
        s.liveParams.set(`${channel}:${param}`, value ?? fallback);
      }
      if (instrument === "sampler" && changes.some(v => v.param === "start" || v.param === "end")) invalidateTrim(channel);
    };
    apply(false);
    remember({
      channel, label: changes[0].param.replaceAll("_", " ") + " of " + c.name, apply,
      value: undo => ({ kind: "instrument", instrument, values: changes.map(({ param, before, after, fallback }) =>
        ({ param, value: undo ? before ?? fallback : after })) }),
    });
    return true;
  };

  // Key by this channel instance. A replacement can reuse its numeric ID.
  const faderHolds = new Map<string, number>();
  const heldMix = new WeakMap<MockChannel, { volume?: number; pan?: number }>();
  const applyMix = (channel: MockChannel, next: Pick<MockChannel, "volume" | "pan" | "mute" | "solo">) => {
    const held = heldMix.get(channel);
    if (held && channel.volume !== next.volume) delete held.volume;
    if (held && channel.pan !== next.pan) delete held.pan;
    Object.assign(channel, next);
  };

  const applyEdit = (e: Edit): boolean => {
    const p = s.project;
    switch (e.kind) {
      case "removeChannel": {
        const removal = captureChannel(e.channel, historyOrder, false);
        moveChannelHistory(removal, false, true);
        historyOrder++;
        return true;
      }
      case "setInstrumentParam":
        return paramEdit(e.channel, [{ param: e.param, value: e.value }], false);
      case "setInstrumentParams":
        return paramEdit(e.channel, e.values, true);
      case "loadSynthPreset": {
        const c = p.channels[channelIndex(e.channel)];
        if (c.kind !== "synth") throw `${c.name} is not a synth channel.`;
        if (!PRESETS.includes(String(e.preset))) throw `There is no synth preset called "${String(e.preset)}".`;
        const before = { synth: c.synth, preset: c.preset };
        const after = { synth: presetValues(e.preset), preset: e.preset };
        if (JSON.stringify(before) === JSON.stringify(after)) return false;
        const apply = (undo: boolean) => {
          const target = Object.assign(s.project.channels[channelIndex(e.channel)], clone(undo ? before : after));
          for (const [param, value] of Object.entries(synthValues(target))) s.liveParams.set(`${e.channel}:${param}`, value);
        };
        apply(false);
        remember({ label: "Preset of " + c.name, channel: e.channel, apply,
          value: undo => ({ kind: "preset", name: (undo ? before : after).preset ?? null }) });
        return true;
      }
      case "setChoke": {
        const c = p.channels[channelIndex(e.channel)];
        const group = clamp(Math.trunc(Number(e.group)), 0, MAX_CHOKE);
        if ((c.choke ?? 0) === group) return false;
        const old = c.choke ?? 0;
        c.choke = group;
        remember({ label: "Choke group of " + c.name, channel: e.channel,
          apply: undo => { s.project.channels[channelIndex(e.channel)].choke = undo ? old : group; },
          value: undo => ({ kind: "choke", group: undo ? old : group }) });
        return true;
      }
      case "setProjectKey": {
        const k = e.key;
        if (k !== null && (!(k.root >= 0 && k.root <= 11) || !SCALES.includes(k.scale))) {
          throw `${String(k.scale)} on ${String(k.root)} is not a key Grooviq knows.`;
        }
        if (JSON.stringify(p.key ?? null) === JSON.stringify(k)) return false;
        const old = p.key ?? null;
        p.key = k ? { root: k.root, scale: k.scale } : null;
        remember({ label: "Project key", apply: undo => { s.project.key = undo ? old : k; },
          value: undo => ({ kind: "key", key: undo ? old : k }) });
        return true;
      }
      case "setChannelMix": {
        const c = p.channels[channelIndex(e.channel)];
        const volume = clamp(finite(e.volume, "volume"), 0, 2);
        const pan = clamp(finite(e.pan, "pan"), -1, 1);
        const mute = Boolean(e.mute);
        const solo = Boolean(e.solo);
        if (c.volume === volume && c.pan === pan && c.mute === mute && c.solo === solo) return false;
        const before = { volume: c.volume, pan: c.pan, mute: c.mute, solo: c.solo };
        const after = { volume, pan, mute, solo };
        const control = volume !== c.volume ? "Volume of " : pan !== c.pan ? "Pan of "
          : mute !== c.mute ? (mute ? "Mute " : "Unmute ") : (solo ? "Solo " : "Unsolo ");
        applyMix(c, after);
        remember({ label: control + c.name, channel: e.channel,
          apply: undo => applyMix(s.project.channels[channelIndex(e.channel)], undo ? before : after),
          value: undo => ({ kind: "mix", ...(undo ? before : after) }) });
        return true;
      }
      case "setSamplerParam":
        if (p.channels[channelIndex(e.channel)].kind === "synth") throw "Not a sampler channel";
        return paramEdit(e.channel, [{ param: e.param, value: e.value }], false);
      case "toggleStep": {
        const tick = stepTick(e.channel, e.step);
        return editPattern((pat) => {
          const before = pat.notes.length;
          pat.notes = pat.notes.filter((n) => !(n.channel === e.channel && n.tick === tick));
          if (pat.notes.length === before) pat.notes.push(noteBase(pat, e.channel, tick, DEFAULT_VELOCITY));
        });
      }
      case "setStepVelocity": {
        const tick = stepTick(e.channel, e.step);
        const velocity = clamp(finite(e.velocity, "velocity"), 0, 1);
        return editPattern((pat) => {
          let found = false;
          for (const n of pat.notes) {
            if (n.channel === e.channel && n.tick === tick) {
              n.velocity = velocity;
              found = true;
            }
          }
          if (!found) pat.notes.push(noteBase(pat, e.channel, tick, velocity));
        });
      }
      case "clearStep": {
        const tick = stepTick(e.channel, e.step);
        return editPattern((pat) => {
          pat.notes = pat.notes.filter((n) => !(n.channel === e.channel && n.tick === tick));
        });
      }
      case "setPatternLength": {
        const steps = clamp(Math.trunc(Number(e.steps)), 1, MAX_STEPS);
        const before = p.pattern.steps;
        const done = editPattern((pat) => {
          pat.steps = steps;
        });
        if (done && s.transport.playing) keepPlaceInLoop(before, steps);
        return done;
      }
      case "setSwing": {
        const swing = clamp(finite(e.swing, "swing"), 0, 1);
        const pattern = p.pattern.id;
        const old = p.pattern.swing;
        if (old === swing) return false;
        const apply = (undo: boolean) => {
          const entry = patternBank.get(pattern)!;
          entry.pattern.swing = undo ? old : swing;
          if (s.project.pattern.id === pattern) {
            s.project.pattern.swing = entry.pattern.swing;
            notesChanged(); entry.revision = s.notesRevision;
          } else entry.revision++;
        };
        saveActivePattern();
        apply(false);
        remember({ pattern, label: "Swing", effect: { kind: "notes", pattern }, apply,
          value: undo => ({ kind: "swing", swing: undo ? old : swing }) });
        return true;
      }
      case "setTempo": {
        const bpm = clamp(finite(e.bpm, "tempo"), bpmMin, bpmMax);
        const old = p.bpm;
        restoreTempo(bpm);
        if (old === bpm) return false;
        remember({ label: "Tempo " + bpm, apply: undo => restoreTempo(undo ? old : bpm),
          value: undo => ({ kind: "tempo", bpm: undo ? old : bpm }) });
        return true;
      }
      case "setTimeSignature": {
        const beats = Number(e.beats);
        const unit = Number(e.unit);
        if (!(beats >= 1 && beats <= 16) || ![2, 4, 8, 16].includes(unit)) {
          throw `${beats}/${unit} is not a time signature Grooviq supports (1 to 16 beats of 2, 4, 8 or 16).`;
        }
        if (p.timeSignature.beats === beats && p.timeSignature.unit === unit) return false;
        const timeSignature = { beats, unit };
        workspaceAdmit({ ...p, timeSignature });
        const old = p.timeSignature;
        p.timeSignature = timeSignature;
        remember({ effect: { kind: "arrangement" }, label: "Time signature " + beats + "/" + unit, apply: undo => {
          const next = undo ? old : timeSignature;
          workspaceAdmit({ ...s.project, timeSignature: next });
          s.project.timeSignature = next;
        } });
        return true;
      }
      default: {
        const unhandled: never = e;
        throw new Error(`Unhandled edit: ${JSON.stringify(unhandled)}`);
      }
    }
  };

  /** Reads a sample file the way `read_and_decode` does, or throws its sentence. */
  const readSample = (path: string) => {
    const name = fileName(path);
    const f = files.get(path);
    if (!f) throw `"${name}" could not be read: No such file or directory (os error 2).`;
    if (f.kind === "folder") throw `"${name}" could not be read: not a regular file.`;
    // The decoder reads the content; the extension is only a hint (sample_file.rs).
    if (f.kind !== "sample") {
      throw `"${name}": This file is not a sound Grooviq can open; use WAV, AIFF, FLAC, MP3 or OGG.`;
    }
  };
  let unconfirmNextSave = false;
  // project/file.rs::entry_name. Saving assigns ZIP entry names only to the saved copy.
  const saveArrangementMedia = (project: Project) => {
    if (!project.arrangement?.audioAssets.length) return;
    const entries: { bytes?: number[]; name: string }[] = [];
    const entryFor = (path: string, bytes?: number[]) => {
      const shared = bytes && entries.find(entry => entry.bytes && sameAudioBytes(entry.bytes, bytes));
      if (shared) return shared.name;
      const name = Array.from(path.split(/[/\\]/).at(-1) ?? "", char =>
        /[\p{Cc}:*?"<>|]/u.test(char) ? "_" : char,
      ).slice(0, 120).join("").replace(/^[. ]+|[. ]+$/g, "") || "sample";
      const entry = { bytes, name: `samples/${entries.length + 1}-${name}` };
      entries.push(entry);
      return entry.name;
    };
    for (const channel of project.channels) {
      if (channel.sample === null || channel.embedded === false) continue;
      const file = files.get(channel.sample);
      entryFor(channel.sample, file?.kind === "sample" ? file.wav ?? undefined : undefined);
    }
    project.arrangementMedia = {};
    for (const asset of project.arrangement.audioAssets) {
      const source = audioSources.get(asset.id);
      if (!source) continue;
      asset.sample.file = entryFor(asset.sample.path, source.bytes);
      project.arrangementMedia[asset.id] = source.bytes.slice();
    }
  };
  const saveTo = (target: string | null) => {
    const path = target === null ? s.path : withExtension(target, "grooviq", false);
    if (path === null) throw "Choose where to save this project.";
    if (files.get(path)?.kind === "project") s.backups.set(path, (s.backups.get(path) ?? 0) + 1);
    const saved = clone({ ...s.project, patterns: allPatterns() });
    saveArrangementMedia(saved);
    files.set(path, { kind: "project", project: saved });
    s.path = path;
    if (unconfirmNextSave) {
      unconfirmNextSave = false;
      if (!dirty()) changed();
      throw "The file was written, but directory durability could not be confirmed. Keep recovery copies and try saving again.";
    }
    markClean();
    return view();
  };
  const openProject = (p: Project, path: string | null, unsaved: boolean): OpenReport => {
    applySeeks();
    stopTransport();
    // Like Controller::load_state, replacing the graph cuts live notes without sending offs.
    s.live.clear();
    s.presses.clear();
    s.previewPresses.clear();
    midiDiscardKeys();
    s.generation += 1;
    s.pendingInput = false;
    faderHolds.clear();
    trimIdentities.clear(); trimUndo = []; trimRedo = []; arrangementUndo = []; arrangementRedo = []; arrangementRevision = 0; playlistChangedAt = 0; historySteppedAt = 0; workspaceRefusal = null;
    editUndo = []; editRedo = []; s.liveTempo = null; s.liveParams.clear();
    s.project = normalise(clone(p));
    for (const intent of pendingMedia.values()) intent.cancelled = true;
    pendingMedia.clear();
    latestMediaRequests.clear();
    mediaTickets.clear();
    cancelledMediaTickets.clear();
    openArrangementMedia();
    clearHistory();
    notesChanged();
    initialisePatterns();
    s.path = path;
    markClean();
    if (unsaved) changed();
    const warnings = p.channels
      .filter((c) => missing(c))
      .map((c) => `Channel "${c.name}": its sample is missing from the project file. Choose Find file… to hear it.`);
    for (const asset of s.project.arrangement?.audioAssets ?? []) {
      const source = audioSources.get(asset.id);
      if (!source) warnings.push(`Audio asset ${asset.id}: its sample is missing from the project file. Choose Find file… to hear it.`);
      else if (source.rate !== asset.sourceRate || source.frames !== asset.sourceFrames) {
        warnings.push(`Audio asset ${asset.id}: decoded geometry differs from saved source metadata; saved trim duration is preserved.`);
      }
    }
    return { view: view(), warnings };
  };

  // --- The transport clock: ticks since play, as the engine reports them. ---
  const ticksNow = () => {
    if (!s.transport.playing) return 0;
    if (s.transport.held !== null) return s.transport.held;
    const seconds = (performance.now() - s.transport.startMs) / 1000;
    return Math.floor(s.transport.startTicks + (seconds * (s.liveTempo ?? s.project.bpm) * PPQ) / 60);
  };
  const reanchor = () => {
    if (!s.transport.playing) return;
    s.transport.startTicks = ticksNow();
    s.transport.startMs = performance.now();
  };
  /** A new pattern length moves the position to the same place in the new loop
   * (engine/src/transport.rs). */
  const keepPlaceInLoop = (oldSteps: number, newSteps: number) => {
    const now = ticksNow();
    const oldLen = oldSteps * STEP_TICKS;
    const newLen = newSteps * STEP_TICKS;
    const inLoop = now % oldLen;
    const loopStart = now - inLoop;
    let target = loopStart + (inLoop % newLen);
    while (target < now) target += newLen;
    s.transport.startTicks = target;
    s.transport.startMs = performance.now();
  };
  /** Stops the clock. Recording ends at the stop tick first: every open note closes there
   * (the recorder's `End`), so a key let go later records nothing more. */
  const stopTransport = () => {
    const end = ticksNow();
    for (const press of [...s.recordOpen.keys()]) closeRecorded(press, end);
    s.recordOpen.clear();
    // The take ends with the transport: the next one has the next number.
    if (s.recording && s.transport.playing) s.take += 1;
    s.transport = { playing: false, startMs: 0, startTicks: 0, held: null };
  };

  let seekApplicationHeld = false;
  let admittedSeekId = 0n;
  let appliedSeekId = 0n;
  // Only the last seek in a block affects the published position and ID.
  let queuedSeek: { tick: number; id: bigint } | null = null;
  const applySeeks = () => {
    if (!queuedSeek) return;
    const { tick, id } = queuedSeek;
    queuedSeek = null;
    s.transport.startTicks = tick;
    s.transport.startMs = performance.now();
    if (s.transport.held !== null) s.transport.held = tick;
    appliedSeekId = id;
    return id.toString();
  };

  // --- The live stream: a fake WebSocket that sends v3 frames at 60 Hz. ---
  const LIVE_PORT = 47999;
  let automationCapture: CommandReply<"automation_meter"> = null;
  let synthObservation: number[] | null = null;
  type SynthMotionSnapshot = { ampStage: number; filterStage: number; lfoPhase: number; ampLevel: number; filterLevel: number; lfoValue: number; voices: number; frames?: number };
  let synthMotion: SynthMotionSnapshot | null = null;
  const encodeLive = () => {
    const buf = new ArrayBuffer(48);
    const v = new DataView(buf);
    v.setUint8(0, 3);
    const sounding = s.tone || (s.transport.playing && s.project.channels.length > 0);
    v.setUint8(1, (s.transport.playing ? 1 : 0) | (s.tone ? 2 : 0));
    const level = sounding ? 0.5 : 0;
    v.setFloat32(4, level, true);
    v.setFloat32(8, level, true);
    v.setBigUint64(12, BigInt(Math.floor(performance.now() * 48)), true);
    v.setUint32(28, 0, true);
    v.setBigUint64(32, BigInt(ticksNow()), true);
    v.setBigUint64(40, appliedSeekId, true);
    return buf;
  };
  const RealWebSocket = window.WebSocket;
  const sockets = new Set<LiveSocket>();
  class LiveSocket {
    binaryType = "arraybuffer";
    readyState = 0;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    constructor() {
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        sockets.add(this);
        this.onopen?.(new Event("open"));
        this.timer = setInterval(() => {
          if (s.livePaused) return;
          this.onmessage?.(new MessageEvent("message", { data: encodeLive() }));
        }, 16);
      }, 0);
    }
    send() {}
    close() {
      if (this.timer) clearInterval(this.timer);
      sockets.delete(this);
      this.readyState = 3;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  const MockWebSocket = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    if (String(url).startsWith(`ws://127.0.0.1:${LIVE_PORT}/`)) return new LiveSocket();
    return new RealWebSocket(url, protocols);
  } as unknown as typeof WebSocket;
  window.WebSocket = MockWebSocket;

  // --- Notes (Task 7): the wire format, edits by id, live notes and the recorder. ---
  const encodeNotes = () => {
    const notes = [...s.project.pattern.notes].sort(
      (a, b) => a.tick - b.tick || a.channel - b.channel || (a.id ?? 0) - (b.id ?? 0),
    );
    const buf = new ArrayBuffer(16 + notes.length * 24);
    const v = new DataView(buf);
    v.setUint32(0, NOTES_MAGIC, true);
    v.setUint32(4, s.notesRevision, true);
    v.setUint32(8, notes.length, true);
    notes.forEach((n, i) => {
      const o = 16 + i * 24;
      v.setUint32(o, n.id ?? 0, true);
      v.setUint32(o + 4, n.channel, true);
      v.setUint32(o + 8, n.tick, true);
      v.setUint32(o + 12, n.length ?? STEP_TICKS, true);
      v.setFloat32(o + 16, n.velocity, true);
      v.setUint8(o + 20, n.key ?? 60);
      v.setUint8(o + 21, n.slide ? 1 : 0);
    });
    return buf;
  };
  /** The ack of a note request made for a project that was replaced since (session.rs
   * `refused_ack`): nothing changes, nothing is announced, the UI fetches the notes. */
  /** session.rs `SessionError::ProjectReplaced`: a channel request made in a replaced project. */
  const sameProject = (generation: unknown) => {
    if (generation !== s.generation) throw "The project changed before this finished, so it was not applied.";
  };
  const refusedAck = () => ({ revision: s.notesRevision, addedIds: [], ignoredIds: [], reload: true, view: view() });
  const editNotes = (e: NotesEdit): NotesAck => {
    if (e.generation !== s.generation || e.patternId !== s.project.pattern.id) return refusedAck();
    const stale = e.baseRevision !== s.notesRevision;
    if (stale) throw "The pattern changed before this note edit arrived. Reload its notes.";
    const ignored: number[] = [];
    const added: number[] = [];
    let clamped = false;
    const touched: MockNote[] = [];
    const done = editPattern((pat) => {
      const has = (id: number) => pat.notes.some((n) => n.id === id);
      for (const id of e.delete ?? []) {
        if (has(id)) pat.notes = pat.notes.filter((n) => n.id !== id);
        else ignored.push(id);
      }
      // By id, so a 10,000-note move is not 10,000 scans.
      const slots = new Map(pat.notes.map((n, i) => [n.id, i]));
      for (const u of e.update ?? []) {
        const id = u.id ?? 0;
        const i = slots.get(id) ?? -1;
        if (i < 0) {
          ignored.push(id);
          continue;
        }
        const n = {
          ...u, id, length: u.length ?? STEP_TICKS, key: u.key ?? DEFAULT_KEY,
          velocity: u.velocity ?? DEFAULT_VELOCITY, slide: u.slide ?? false,
        };
        clamped = clampNote(n) || clamped;
        channelIndex(n.channel);
        pat.notes[i] = n;
        touched.push(n);
      }
      for (const a of e.add ?? []) {
        if (pat.notes.length >= MAX_NOTES) throw `A pattern holds at most ${MAX_NOTES} notes.`;
        channelIndex(a.channel);
        const n: MockNote = { ...a, id: takeNoteId(pat) };
        clamped = clampNote(n) || clamped;
        pat.notes.push(n);
        touched.push(n);
        added.push(n.id!);
      }
      growToNotes(pat, touched);
    });
    if (done) changedWithoutPlaylistPages();
    return { revision: s.notesRevision, addedIds: added, ignoredIds: ignored, reload: stale || clamped, view: view() };
  };
  /** session.rs `disarm`: recording switches itself off because `dropped` recorded notes did not
   * fit (the note cap, or the pattern's used-up note ids); the notes held now are refused too,
   * and counted with them. */
  const stopsItself = (dropped: number, reason: "noteCap" | "noteIds" = "noteCap") => {
    const lost = dropped + s.recordOpen.size;
    s.recordOpen.clear();
    if (s.recording && s.transport.playing) s.take += 1;
    s.recording = false;
    const notes = lost === 1 ? "1 recorded note was" : `${lost} recorded notes were`;
    emitEvent("recording-stopped", {
      reason,
      dropped: lost,
      message:
        reason === "noteIds"
          ? `Recording stopped: this pattern has used up its note ids (save and reopen the project to renumber them). ${notes} not added.`
          : `Recording stopped: this pattern holds ${MAX_NOTES} notes, the most a pattern can hold. ${notes} not added.`,
    });
  };
  /** The recorder (recorder.rs): a press's note-on and note-off become a note at the tick it
   * was heard, in the loop; an open note ends when recording stops. Notes are overdubbed. */
  const closeRecorded = (press: number, now: number) => {
    const open = s.recordOpen.get(press);
    if (!open) return;
    s.recordOpen.delete(press);
    const { channel, key: note } = open;
    if (!s.project.channels.some((c) => c.id === channel)) return;
    // session.rs `collect_recorded`: what fits is the note cap and the ids left (u32::MAX is
    // never handed out); a note that does not fit is not added, and recording switches off
    // and says why.
    const pat = s.project.pattern;
    const room = MAX_NOTES - pat.notes.length;
    const ids = 0xffff_ffff - Math.max(1, pat.nextNoteId ?? 1);
    if (Math.min(room, ids) < 1) {
      stopsItself(1, ids < room ? "noteIds" : "noteCap");
      return;
    }
    const loop = s.project.pattern.steps * STEP_TICKS;
    editPattern((pat) => {
      const n: MockNote = {
        id: takeNoteId(pat),
        channel,
        tick: open.tick % loop,
        length: Math.max(1, now - open.tick),
        key: note,
        velocity: open.velocity,
        slide: false,
      };
      pat.notes.push(n);
      growToNotes(pat, [n]);
    }, open.take);
    changed();
  };

  // --- Commands. ---
  const checkStamp = (stamp: PatternStamp | null | undefined) => {
    if (stamp && stamp.generation !== s.generation) throw "The project changed before this finished, so it was not applied.";
    if (!stamp || stamp.patternId !== s.project.pattern.id || stamp.revision !== s.notesRevision) {
      throw "The pattern changed before this gesture finished. Reload its notes.";
    }
  };
  const patternsView = (): PatternsView => { saveActivePattern(); return { generation: s.generation, revision: patternsRevision, arrangementRevision,
    playlistChangedAt: pendingMedia.size || mediaWarnings().length ? undefined : playlistChangedAt,
    selected: s.project.pattern.id, patterns: [...patternBank.entries()].map(([id, entry]) => ({ id, name: entry.pattern.name, revision: entry.revision, steps: entry.pattern.steps })), view: view() }; };
  const managePattern = ({ edit, generation, revision }: CommandMap["pattern_edit"]["args"]): PatternReply => {
    const settlement = { recordingDisarmed: false, waiting: false };
    const refuse = (reason: RefusalReason, message: string): PatternReply => ({ status: "refused", reason, message, state: patternsView(), settlement });
    if (generation !== s.generation) return refuse("projectReplaced", "The project changed before this finished, so it was not applied.");
    if (revision !== patternsRevision) return refuse("staleRevision", "Patterns changed. Reload the pattern list.");
    saveActivePattern();
    const disarmForSettlement = () => {
      for (const press of [...s.recordOpen.keys()]) closeRecorded(press, ticksNow());
      s.recording = false; settlement.recordingDisarmed = true; settlement.waiting = true;
      return refuse("recordingSettling", "Recording is ending. Wait for its final notes, then retry.");
    };
    if (edit.kind === "settle") {
      if (s.recording) return disarmForSettlement();
      return { status: "applied", state: patternsView(), settlement };
    }
    const beforeBank = new Map(patternBank);
    const candidate = new Map([...patternBank].map(([id, entry]) => [id, { pattern: clone(entry.pattern), revision: entry.revision, history: entry.history }]));
    let nextId = s.project.nextId;
    const reservedArrangementIds = new Set(arrangementIds(s.project.arrangement));
    const allocate = () => {
      while (nextId < 0xffffffff && (candidate.has(nextId) || s.project.channels.some((c) => c.id === nextId) || s.project.patternClips?.some((c) => c.id === nextId) || reservedArrangementIds.has(nextId))) nextId++;
      if (nextId >= 0xffffffff) return null;
      return nextId++;
    };
    let selected = s.project.pattern.id;
    const previousClips = s.project.patternClips ?? [];
    let clips = clone(previousClips);
    const previousRows = s.project.arrangement?.clips;
    let rows = previousRows;
    let removedCount = 0;
    if ((edit.kind === "select" || edit.kind === "delete" || edit.kind === "deleteWithClips" || edit.kind === "rename" || edit.kind === "duplicate")
      && !candidate.has(edit.pattern)) {
      return refuse("unknownPattern", `Pattern ${edit.pattern} no longer exists. Reload the pattern list.`);
    }
    if ((edit.kind === "select" && edit.pattern === selected) || (edit.kind === "rename" && candidate.get(edit.pattern)!.pattern.name === edit.name)) return { status:"applied", state:patternsView(), settlement };
    if (edit.kind === "create" || edit.kind === "duplicate" || edit.kind === "makeUnique") {
      let source = edit.kind === "duplicate" ? edit.pattern : undefined;
      let clip: { id: number; pattern: number } | undefined;
      if (edit.kind === "makeUnique") { clip = clips.find((c) => c.id === edit.clip); if (!clip) return refuse("unknownClip", "Clip no longer exists."); source = clip.pattern; }
      if (edit.kind !== "create" && !candidate.has(source!)) return refuse("unknownPattern", `Pattern ${source} no longer exists. Reload the pattern list.`);
      const id = allocate(); if (id === null) return refuse("idExhausted", "Project ids are exhausted.");
      const pattern = edit.kind === "create" ? { id, name: edit.name, steps: 16, swing: 0, notes: [], nextNoteId: 1 } : { ...clone(candidate.get(source!)!.pattern), id };
      candidate.set(id, { pattern, revision: 1, history: emptyHistory() });
      if (clip) clip.pattern = id;
    } else if (edit.kind === "rename") candidate.get(edit.pattern)!.pattern.name = edit.name;
    else if (edit.kind === "select") selected = edit.pattern;
    else if (edit.kind === "delete" || edit.kind === "deleteWithClips") {
      if (edit.kind === "deleteWithClips" && edit.arrangementRevision !== arrangementRevision) return refuse("staleRevision", "The clips changed.");
      if (candidate.size === 1) return refuse("lastPattern", "Keep at least one pattern.");
      clips = clips.filter(c => c.pattern !== edit.pattern);
      rows = previousRows?.filter(c => c.content.type !== "pattern" || c.content.pattern !== edit.pattern);
      removedCount = previousClips.length - clips.length + (previousRows?.length ?? 0) - (rows?.length ?? 0);
      if (removedCount !== (edit.kind === "deleteWithClips" ? edit.clipCount : 0)) {
        return { status: "refused", reason: "referencedPattern", clipCount: removedCount,
          message: "This pattern is still used by a clip.", state: patternsView(), settlement };
      }
      candidate.delete(edit.pattern);
      if (selected === edit.pattern) selected = candidate.keys().next().value!;
    }
    // Match writer admission before committing any candidate, including the allocator.
    if (new TextEncoder().encode(JSON.stringify({ ...s.project, patterns: [...candidate.values()].map((e) => e.pattern) })).byteLength > 64 * 1024 * 1024) return refuse("fileBudget", "The project is too big to save.");
    if (selected !== s.project.pattern.id && s.recording) return disarmForSettlement();
    if (selected !== s.project.pattern.id) candidate.get(selected)!.revision++;
    patternBank.clear(); for (const [id, entry] of candidate) patternBank.set(id, entry);
    const current = patternBank.get(selected)!;
    s.project.pattern = current.pattern; s.notesRevision = current.revision; s.history = current.history;
    s.project.nextId = nextId; s.project.patternClips = clips;
    if (s.project.arrangement && rows) s.project.arrangement.clips = rows;
    if (edit.kind !== "select") {
      for (const history of noteHistories()) closeTakes(history);
      if (edit.kind === "rename") {
        const pattern = edit.pattern;
        const old = beforeBank.get(pattern)!.pattern.name;
        remember({ label: "Rename " + old + " to " + edit.name, pattern, effect: { kind: "patternList", pattern },
          value: undo => ({ kind: "rename", name: undo ? old : edit.name }),
          apply: undo => {
            patternBank.get(pattern)!.pattern.name = undo ? old : edit.name;
            patternsRevision++;
          } });
      } else {
        const removed = edit.kind === "delete" || edit.kind === "deleteWithClips";
        const id = removed ? edit.pattern : nextId - 1;
        const bank = removed ? beforeBank : candidate;
        const index = [...bank.keys()].indexOf(id);
        let dormant = bank.get(id)!;
        const label = removed ? (removedCount ? "Delete pattern and clips" : "Delete pattern")
          : edit.kind === "makeUnique" ? "Make pattern unique" : edit.kind === "duplicate" ? "Copy pattern" : "Add pattern";
        remember({ effect: { kind: "arrangement" }, label, pattern: id, removes: undo => undo !== removed ? id : undefined, apply: undo => {
          if (undo !== removed) {
            dormant = patternBank.get(id)!;
            patternBank.delete(id);
            if (s.project.pattern.id === id) {
              const next = patternBank.values().next().value!;
              s.project.pattern = next.pattern;
              s.notesRevision = next.revision;
              s.history = next.history;
            }
          } else {
            const entries = [...patternBank.entries()];
            dormant.revision++;
            entries.splice(index, 0, [id, dormant]);
            patternBank.clear();
            for (const [key, entry] of entries) patternBank.set(key, entry);
          }
          if (removedCount || edit.kind === "makeUnique") {
            s.project.patternClips = clone(undo ? previousClips : clips);
            if (s.project.arrangement && previousRows && rows) s.project.arrangement.clips = undo ? previousRows : rows;
          }
          patternsRevision++;
        } });
      }
    }
    patternsRevision++; changed();
    return { status: "applied", state: patternsView(), settlement };
  };

  const nextChannelIdentity = () => {
    let id=s.project.nextId;
    const reservedArrangementIds = new Set(arrangementIds(s.project.arrangement));
    while (id < 0xffffffff && (s.project.channels.some((c) => c.id===id) || patternBank.has(id) || s.project.patternClips?.some((c) => c.id===id) || reservedArrangementIds.has(id))) id++;
    if (id>=0xffffffff) throw "Project ids are exhausted.";
    return id;
  };
  const requireEmptyArrangement = () => {
    const arrangement = s.project.arrangement;
    if ((s.project.patternClips?.length ?? 0) || (arrangement && (arrangement.tracks.length || arrangement.clips.length || arrangement.audioAssets.length || arrangement.loopRegion))) {
      throw "Nonempty arrangement is outside the reduced workspace fixture";
    }
  };
  const workspaceStamp = (args: Record<string, unknown>) => {
    if (args.generation !== s.generation) throw "Project replaced; reload arrangement";
    if (args.revision !== arrangementRevision) throw "Stale arrangement revision; reload arrangement";
    if (arrangementRevision >= Number.MAX_SAFE_INTEGER) throw "Arrangement revisions exhausted; reopen project";
  };
  const workspaceAdmit = (candidate: Project, scoped = true, patterns = allPatterns()) => {
    if (scoped && workspaceRefusal !== null) { const error = workspaceRefusal; workspaceRefusal = null; throw error; }
    if (new TextEncoder().encode(JSON.stringify({ ...candidate, patterns })).length > 64 * 1024 * 1024) throw "The project is too big to save.";
  };
  const publishChannelAddition = (channel: MockChannel, mixer: Project["mixer"]) => {
    const candidate = { ...s.project, mixer, channels: [...s.project.channels, channel], nextId: channel.id + 1 };
    workspaceAdmit(candidate);
    clearWorkspaceRedo();
    for (const history of noteHistories()) closeTakes(history);
    s.project = candidate;
    arrangementUndo.push({ order: historyOrder++, addedChannel: channel.id });
    pruneWorkspaceHistory();
    changed();
    return view();
  };
  const publishFreshChannel = (channel: MockChannel) => {
    const mixer: NonNullable<Project["mixer"]> = s.project.mixer ?? {
      mode: "legacyDirect", tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 1, nextSendId: 1,
    };
    const id = mixer.nextTrackId;
    const full = id >= 0xffff_ffff || mixer.tracks.length >= 16_384 || mixer.sources.length >= 65_536;
    const next: Project["mixer"] = full ? s.project.mixer : {
      ...mixer, mode: "routed", nextTrackId: id + 1,
      tracks: [...mixer.tracks, { id, name: channel.name, color: channel.color, autoChannel: channel.id,
        output: 0, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
      sources: [...mixer.sources, { source: { channel: channel.id }, destination: id }],
    };
    const added = publishChannelAddition(channel, next);
    return full ? { ...added, mixerFallback: channel.id } : added;
  };
  const captureChannel = (channel: number, order: number, isAddition: boolean): ChannelSnapshot => {
    const row = channelIndex(channel);
    const automation = (s.project.arrangement?.clips ?? []).flatMap((clip, row) =>
      clip.content.type === "automation" && clip.content.target.channel === channel ? [{ row, clip }] : []);
    if (!isAddition && automation.length) {
      throw "Remove this channel's automation clips before removing the channel.";
    }
    saveActivePattern();
    const notes = new Map<number, { row: number; note: MockNote }[]>();
    for (const [id, entry] of patternBank) {
      const removed = entry.pattern.notes.flatMap((note, row) => note.channel === channel ? [{ row, note: clone(note) }] : []);
      if (removed.length) notes.set(id, removed);
    }
    const sources = s.project.mixer?.sources ?? [];
    const sourceRow = sources.findIndex(assignment => assignment.source.channel === channel);
    const route = sourceRow >= 0 ? { row: sourceRow, assignment: sources[sourceRow] } : undefined;
    const tracks = s.project.mixer?.tracks ?? [];
    const index = tracks.findIndex(t => t.autoChannel === channel);
    const strip = index < 0 ? undefined : { row: index, track: tracks[index] };
    return { order, isAddition, channel: clone(s.project.channels[row]), row, automation, notes, route, strip };
  };
  const moveChannelHistory = (change: ChannelSnapshot, restore: boolean, newEdit: boolean) => {
    const channel = change.channel.id;
    const channels = [...s.project.channels];
    if (restore) {
      if (channels.length >= MAX_CHANNELS) throw "Too many channels";
      channels.splice(change.row, 0, clone(change.channel));
    } else channels.splice(change.row, 1);
    const bank = new Map(patternBank);
    let notesChangedInAnyPattern = false;
    for (const [id, removed] of change.notes) {
      const entry = bank.get(id);
      if (!entry) continue;
      const notes = entry.pattern.notes.filter(note => note.channel !== channel);
      if (restore) {
        if (notes.length + removed.length > MAX_NOTES) throw "Too many notes";
        for (const { row, note } of removed) notes.splice(row, 0, clone(note));
      }
      bank.set(id, { ...entry, revision: entry.revision + 1, pattern: { ...entry.pattern, notes } });
      notesChangedInAnyPattern = true;
    }
    const current = bank.get(s.project.pattern.id)!;
    const candidate: Project = { ...s.project, channels, pattern: current.pattern };
    if (change.automation.length && candidate.arrangement) {
      const arrangement = candidate.arrangement;
      const clipIds = new Set(change.automation.map(({ clip }) => clip.id));
      const clips = arrangement.clips.filter(clip => !clipIds.has(clip.id));
      if (restore) {
        for (const { row, clip } of change.automation) {
          if (!arrangement.tracks.some(track => track.id === clip.track)) {
            throw "Restore the automation's Playlist track before restoring the channel.";
          }
          clips.splice(row, 0, clip);
        }
      }
      candidate.arrangement = { ...arrangement, clips };
    }
    const mixer = candidate.mixer;
    if (mixer) {
      const sources = mixer.sources.filter(assignment => assignment.source.channel !== channel);
      const route = change.route;
      const tracks = [...mixer.tracks];
      if (change.strip) {
        const { track: t, row } = change.strip;
        const index = tracks.findIndex(track => track.id === t.id);
        if (restore) {
          if (index >= 0) tracks[index] = t;
          else tracks.splice(row, 0, t);
        } else if (index >= 0) {
          const used = t.output !== 0 || t.level === "silence" || t.level.db !== 0 || t.pan !== 0 || t.mute || t.solo
            || t.inserts.length || sources.some(a => a.destination === t.id) || tracks.some(track => track.output === t.id)
            || mixer.sends.some(s => s.from === t.id || s.to === t.id) || mixer.sidechains.some(s => s.from === t.id);
          if (used) tracks[index] = { ...t, autoChannel: undefined };
          else tracks.splice(index, 1);
        }
      }
      if (restore && route && tracks.some(track => track.id === route.assignment.destination)) {
        sources.splice(route.row, 0, route.assignment);
      }
      const [master] = tracks;
      const neutral = tracks.length === 1 && master.id === 0 && master.output === null && !master.inserts.length
        && master.level !== "silence" && master.level.db === 0 && master.pan === 0 && !master.mute && !master.solo;
      candidate.mixer = { ...mixer, tracks, sources, mode: neutral && !sources.length && !mixer.sends.length && !mixer.sidechains.length ? "legacyDirect" : "routed" };
    }
    workspaceAdmit(candidate, true, [...bank.values()].map(entry => entry.pattern));
    if (newEdit) clearWorkspaceRedo();
    for (const history of noteHistories()) closeTakes(history);
    if (!restore) {
      const stamp = change.channel.kind === "synth" ? null : trimView(channel).stamp;
      const suspend = (entries: TrimChange[]) => entries.flatMap(entry => {
        if (entry.channel !== channel) return [entry];
        return stamp !== null && entry.stamp === stamp ? [{ ...entry, stamp: null }] : [entry];
      });
      trimUndo = suspend(trimUndo);
      trimRedo = suspend(trimRedo);
      trimIdentities.delete(channel);
      // The old engine incarnation's presses and pending capture cannot come back.
      const prefix = `${channel}:`;
      for (const key of s.live.keys()) if (key.startsWith(prefix)) s.live.delete(key);
      for (const [press, key] of s.presses) {
        if (!key.startsWith(prefix)) continue;
        s.presses.delete(press);
        s.previewPresses.delete(press);
        s.recordOpen.delete(press);
      }
      if (s.selected === channel) midiDiscardKeys();
    }
    s.project = candidate;
    for (const [id, entry] of bank) patternBank.set(id, entry);
    if (current.revision !== s.notesRevision) notesChanged();
    if (notesChangedInAnyPattern) patternsRevision++;
    if (restore && change.channel.kind !== "synth") {
      const stamp = trimView(channel).stamp;
      for (const entry of [...trimUndo, ...trimRedo]) if (entry.channel === channel && entry.stamp === null) entry.stamp = stamp;
    }
    if (newEdit) {
      arrangementUndo.push(change);
      pruneWorkspaceHistory();
    }
  };
  const admitTrimInverse = (entry: TrimChange, undo: boolean, scoped = true) => {
    if (trimView(entry.channel).stamp !== entry.stamp) {
      const expected = undo ? entry.after : entry.before;
      const { sampler } = s.project.channels[channelIndex(entry.channel)];
      if (!scoped || sampler.start !== expected[0] || sampler.end !== expected[1]) throw "Sample or trim changed; reload trim";
    }
    const candidate = clone(s.project); const c = candidate.channels[channelIndex(entry.channel)];
    for (const [index, key] of ["start", "end"].entries()) {
      const value = (undo ? entry.before : entry.after)[index];
      if (value === undefined) delete c.sampler[key]; else c.sampler[key] = value;
    }
    workspaceAdmit(candidate, scoped);
  };
  const emptyArrangement = (): Arrangement => ({ tracks: [], clips: [], audioAssets: [], loopRegion: null });
  const mediaWarnings = () => (s.project.arrangement?.audioAssets ?? []).flatMap(asset => {
    const source = audioSources.get(asset.id);
    if (!source) return [`Audio asset ${asset.id} is missing. Select a clip and choose Find file… to hear it.`];
    if (source.rate !== asset.sourceRate || source.frames !== asset.sourceFrames) {
      return [`Audio asset ${asset.id}: decoded geometry differs from saved provenance; trim duration is preserved and unavailable decoded frames are silent.`];
    }
    return [];
  });
  const clipPatch = (index: number | undefined, previousTotal: number, previousId: number | null) => {
    const clips = s.project.arrangement?.clips;
    if (index === undefined || !clips) return {};
    const replacement = clips.length < previousTotal ? null : clips[index];
    if (replacement && replacement.content.type !== "pattern") return {};
    return { patch: {
      baseGeneration: s.generation, baseRevision: arrangementRevision - 1, previousTotal, total: clips.length,
      rows: [{ index, previousId, replacement: replacement ? { ...replacement, content: replacement.content as PatternContent } : null }],
      view: view(), songError: null, pendingRequests: Array.from(pendingMedia.values(), intent => intent.request), warnings: mediaWarnings(),
    } };
  };
  const arrangementReply = (request: number | null, changed: boolean, createdIds: number[], message: string | null = null): ArrangementReply => ({
    status: message === null ? "applied" : "refused", generation: s.generation, revision: arrangementRevision,
    request, createdIds, changed, reload: message !== null, message, warnings: mediaWarnings(),
  });
  const workspaceView = ({ offset, limit }: CommandArgs<"arrangement_view">): CommandReply<"arrangement_view"> => {
    if (limit < 1 || limit > 1024) throw "Read 1..1024 clips per page";
    if (s.project.patternClips?.length) requireEmptyArrangement();
    const arrangement = s.project.arrangement ?? emptyArrangement();
    const clips = arrangement.clips.slice(offset, offset + limit).map(({ content, ...clip }) => {
      if (content.type !== "automation") return { ...clip, content: clone(content) };
      const { points, ...summary } = content;
      return { ...clip, content: { ...clone(summary), pointCount: points.length } };
    });
    const audioAssets = arrangement.audioAssets.map(asset => ({ ...clone(asset), missing: !audioSources.has(asset.id) }));
    return { generation: s.generation, revision: arrangementRevision, offset, total: arrangement.clips.length,
      clips, tracks: clone(arrangement.tracks), audioAssets, loopRegion: arrangement.loopRegion, playMode: s.project.playMode ?? "pattern",
      songError: null, pendingRequests: Array.from(pendingMedia.values(), intent => intent.request), warnings: mediaWarnings() };
  };
  const arrangementCurve = ({ generation, revision, clip }: CommandArgs<"arrangement_curve">): CommandReply<"arrangement_curve"> => {
    if (generation !== s.generation || revision !== arrangementRevision) throw "Stale curve request; reload";
    const source = s.project.arrangement?.clips.find(candidate => candidate.id === clip);
    if (!source) throw "Unknown clip";
    if (source.content.type !== "automation") throw "Not an automation clip";
    return { generation, revision, clip, points: clone([...source.content.points]) };
  };
  const workspaceMode = (args: CommandArgs<"arrangement_mode">) => {
    try {
      workspaceStamp(args);
      const mode = args.mode; const changedMode = (s.project.playMode ?? "pattern") !== mode;
      if (changedMode) { workspaceAdmit({ ...s.project, playMode: mode }); s.project.playMode = mode; changed(); }
      return arrangementReply(null, changedMode, []);
    } catch (error) { return arrangementReply(null, false, [], String(error)); }
  };
  type Choice =
    | { kind: "edit"; item: ProjectChange }
    | { kind: "trim"; item: TrimChange }
    | { kind: "workspace"; item: WorkspaceChange }
    | { kind: "notes"; item: NoteChange; pattern: number };
  const nextChange = (undo: boolean): Choice | undefined => {
    saveActivePattern();
    const choices: Choice[] = [];
    const edit = (undo ? editUndo : editRedo).at(-1);
    const trim = (undo ? trimUndo : trimRedo).at(-1);
    const clip = (undo ? arrangementUndo : arrangementRedo).at(-1);
    if (edit) choices.push({ kind: "edit", item: edit });
    if (trim) choices.push({ kind: "trim", item: trim });
    if (clip) choices.push({ kind: "workspace", item: clip });
    for (const [pattern, { history }] of patternBank) {
      const item = (undo ? history.undo : history.redo).at(-1);
      if (item) choices.push({ kind: "notes", item, pattern });
    }
    choices.sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0));
    return undo ? choices.at(-1) : choices[0];
  };
  const historyHead = (undo: boolean, choice = nextChange(undo)): HistoryHead | null => {
    if (!choice) return null;
    const token = [s.generation, Number(undo), choice.item.order].join(":");
    const name = (id: number) => s.project.channels.find(c => c.id === id)?.name ?? "instrument";
    let label: string;
    let value: HistoryValue | null = null;
    let pattern: number | null = null;
    let channel: number | null = null;
    switch (choice.kind) {
      case "edit":
        label = choice.item.label;
        value = choice.item.value?.(undo) ?? null;
        pattern = choice.item.pattern ?? null;
        channel = choice.item.channel ?? null;
        break;
      case "notes": {
        pattern = choice.pattern;
        const { before, after, stepsBefore, stepsAfter, recorded } = choice.item;
        const channels = new Set([...before, ...after].map(n => n.channel));
        if (channels.size === 1) channel = channels.values().next().value!;
        if (recorded) label = "Record on " + (channel === null ? channels.size + " instruments" : name(channel));
        else if (!before.length && !after.length) {
          value = { kind: "length", steps: undo ? stepsBefore : stepsAfter };
          label = "Pattern length " + value.steps + " steps";
        } else if (before.length && after.length) label = "Edit notes";
        else {
          const notes = after.length ? after : before;
          const one = notes[0];
          label = (after.length ? "Add " : "Remove ") + (notes.length === 1
            ? (plain(one) ? "step " + (one.tick / STEP_TICKS + 1) : "note") + " on " + name(one.channel)
            : notes.length + " notes");
        }
        break;
      }
      case "trim": channel = choice.item.channel; label = "Trim " + name(channel); break;
      case "workspace": {
        const c = choice.item;
        if ("addedChannel" in c) { channel = c.addedChannel; label = "Add channel " + name(channel); }
        else if ("channel" in c) { channel = c.channel.id; label = (c.isAddition ? "Add " : "Remove ") + "channel " + c.channel.name; }
        else { label = "Edit Playlist"; pattern = c.addedPatterns[0]?.initial.id ?? null; }
      }
    }
    return { token, label: Array.from(label.trim()).slice(0, 40).join(""), value, pattern, channel };
  };
  const stepProjectHistory = (args: CommandArgs<"arrangement_history">, token?: string): CommandReply<"arrangement_history"> => {
    try {
      if (s.project.patternClips?.length) requireEmptyArrangement();
      workspaceStamp(args);
      const undo = args.undo;
      const choice = nextChange(undo);
      const head = historyHead(undo, choice);
      if (token !== undefined && head?.token !== token) throw "The next history action changed. Refresh and try again.";
      const [arrangementSource, arrangementDestination] = undo ? [arrangementUndo, arrangementRedo] : [arrangementRedo, arrangementUndo];
      const targets = () => ({
        ...(head && { appliedToken: head.token }),
        ...(head?.pattern != null && patternBank.has(head.pattern) && { pattern: head.pattern }),
        ...(head?.channel != null && s.project.channels.some(c => c.id === head.channel) && { channel: head.channel }),
      });
      const removesSelected = choice?.kind === "edit" ? choice.item.removes?.(undo) === s.project.pattern.id
        : choice?.kind === "workspace" && "addedPatterns" in choice.item && undo &&
          choice.item.addedPatterns.some(a => a.initial.id === s.project.pattern.id);
      if (removesSelected && s.recording && head) {
        for (const press of [...s.recordOpen.keys()]) closeRecorded(press, ticksNow());
        s.recording = false;
        return { status: "refused", generation: s.generation, revision: arrangementRevision, message: "Recording is ending.",
          reload: true, reason: "recordingSettling", token: head.token };
      }
      let effect: HistoryEffect = { kind: "empty" };
      if (choice?.kind === "edit") {
        const entry = choice.item;
        entry.apply(undo);
        for (const history of noteHistories()) closeTakes(history);
        (undo ? editUndo : editRedo).pop();
        (undo ? editRedo : editUndo).push(entry);
        if (["mix", "instrument", "tempo", "preset", "choke", "key"].includes(entry.value?.(undo).kind ?? "")) changedWithoutPlaylistPages();
        else changed();
        historySteppedAt = arrangementRevision;
        effect = entry.effect ?? { kind: "project" };
      } else if (choice?.kind === "workspace") {
        const clip = choice.item;
        if ("addedChannel" in clip || "channel" in clip) {
          const change = "addedChannel" in clip ? captureChannel(clip.addedChannel, clip.order, true)
            : clip.isAddition || undo ? clip : captureChannel(clip.channel.id, clip.order, false);
          const restore = change.isAddition ? !undo : undo;
          moveChannelHistory(change, restore, false);
          arrangementSource.pop();
          arrangementDestination.push(change.isAddition && restore
            ? { order: change.order, addedChannel: change.channel.id } : change);
          changed();
          return { status: "applied", generation: s.generation, revision: arrangementRevision, effect: { kind: "arrangement" }, ...targets() };
        }
        const previous = s.project.arrangement ?? emptyArrangement();
        const candidate: Project = { ...s.project, arrangement: cloneArrangement(undo ? clip.before : clip.after) };
        const bank = new Map(patternBank);
        for (const added of clip.addedPatterns) {
          const id = added.initial.id;
          if (undo) {
            if (!bank.delete(id)) throw "Unique source no longer exists";
          } else {
            if (bank.has(id)) throw "Unique source already exists";
            const floor = added.dormant;
            const pattern = clone(added.initial);
            pattern.nextNoteId = Math.max(pattern.nextNoteId ?? 1, floor?.pattern.nextNoteId ?? 1);
            bank.set(id, { pattern, revision: (floor?.revision ?? 1) + 1, history: floor?.history ?? emptyHistory() });
          }
        }
        const selected = bank.get(candidate.pattern.id) ?? bank.values().next().value;
        if (!selected) throw "No pattern remains";
        candidate.pattern = selected.pattern;
        workspaceAdmit(candidate, true, [...bank.values()].map(entry => entry.pattern));
        if (clip.addedPatterns.length) {
          for (const added of clip.addedPatterns) {
            if (undo) added.dormant = patternBank.get(added.initial.id);
          }
          patternBank.clear();
          for (const [id, entry] of bank) patternBank.set(id, entry);
          s.project.pattern = selected.pattern;
          s.notesRevision = selected.revision;
          s.history = selected.history;
          patternsRevision++;
        }
        s.project.arrangement = candidate.arrangement;
        if (clip.media) {
          const source = undo ? clip.media.before : clip.media.after;
          if (source) audioSources.set(clip.media.asset, source);
          else audioSources.delete(clip.media.asset);
        }
        arrangementSource.pop();
        arrangementDestination.push(clip);
        changed(); effect = { kind: "arrangement" };
        if (clip.patchIndex !== undefined) {
          const prior = previous.clips.length < candidate.arrangement!.clips.length ? null : previous.clips[clip.patchIndex].id;
          return { status: "applied", generation: s.generation, revision: arrangementRevision, effect,
            ...targets(), ...clipPatch(clip.patchIndex, previous.clips.length, prior) };
        }
      } else if (choice?.kind === "trim") {
        const trim = choice.item;
        admitTrimInverse(trim, undo); moveTrimHistory(trim, undo); effect = { kind: "samplerTrim", channel: trim.channel };
      } else if (choice?.kind === "notes") {
        const note = { pattern: choice.pattern, change: choice.item };
        const entry = patternBank.get(note.pattern)!;
        if (!localNoteChange(entry.history, undo)) throw "Restore the missing instrument before applying its note history.";
        const candidate = clone(s.project); const [out, put] = undo ? [note.change.after, note.change.before] : [note.change.before, note.change.after];
        const ids = new Set([...out,...put].map((item) => item.id));
        const pattern = { ...entry.pattern, notes: [...entry.pattern.notes.filter((item) => !ids.has(item.id)), ...clone(put)], steps: undo ? note.change.stepsBefore : note.change.stepsAfter };
        const patterns = allPatterns().map((item) => item.id === note.pattern ? pattern : item);
        candidate.patterns = patterns;
        if (note.pattern === candidate.pattern.id) candidate.pattern = pattern;
        if (workspaceRefusal !== null) { const error=workspaceRefusal;workspaceRefusal=null;throw error; }
        if (new TextEncoder().encode(JSON.stringify(candidate)).length > 64 * 1024 * 1024) throw "The project is too big to save.";
        stepPatternHistory(note.pattern, undo); effect = { kind: "notes", pattern: note.pattern };
      }
      return { status: "applied", generation: s.generation, revision: arrangementRevision, effect, ...targets() };
    } catch (error) { return { status: "refused", generation: s.generation, revision: arrangementRevision, message: String(error), reload: true }; }
  };
  const sameAutomationTarget = (left: AutomationTarget, right: AutomationTarget) =>
    left.type === right.type && left.channel === right.channel &&
    (left.type !== "instrumentParam" || (right.type === "instrumentParam" &&
      left.instrument === right.instrument && left.param === right.param));
  const sameCurve = (left: readonly CurvePoint[], right: readonly CurvePoint[]) =>
    left.length === right.length && left.every((point, index) =>
      point.tick === right[index].tick && point.value === right[index].value && point.mode === right[index].mode);
  /** Finite clip-edit counterpart to Session::edit_arrangement. */
  const editArrangement = (args: CommandArgs<"arrangement_edit">) => {
    try {
      const maxSongTicks = 38_400_000;
      const maxCurvePoints = 16_384, maxTotalPoints = 1_000_000;
      const int = (value: unknown, max = maxSongTicks): number => { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw "Invalid arrangement integer"; return value; };
      const safeUint = (value: unknown) => int(value, Number.MAX_SAFE_INTEGER);
      const raw = args.editsJson;
      if (new TextEncoder().encode(raw).length > 64 * 1024 * 1024) throw "Arrangement request exceeds 64 MiB";
      const operations: unknown = JSON.parse(raw);
      if (!Array.isArray(operations)) throw "Invalid arrangement batch";
      let requestedAutomationPoints = 0;
      const required = <T,>(value: T | undefined, key: string): T => {
        if (value === undefined) throw `missing field \`${key}\``;
        return value;
      };
      const serdeType = (value: unknown) => {
        if (typeof value === "number") return `${Number.isInteger(value) ? "integer" : "floating point"} \`${value}\``;
        if (typeof value === "string") return `string ${JSON.stringify(value)}`;
        if (typeof value === "boolean") return `boolean \`${value}\``;
        if (value === null) return "null";
        return Array.isArray(value) ? "sequence" : "map";
      };
      const record = (value: unknown): Record<string, unknown> => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw `invalid type: ${serdeType(value)}, expected an object with named fields`;
        }
        return value as Record<string, unknown>;
      };
      const integerMax = { u8: 255, u32: 0xffffffff, u64: 2 ** 64, usize: 2 ** 64 };
      const integerField = (value: unknown, width: keyof typeof integerMax): number => {
        if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= integerMax[width]) return value;
        const kind = typeof value === "number" && Number.isInteger(value) ? "value" : "type";
        throw `invalid ${kind}: ${serdeType(value)}, expected ${width}`;
      };
      const u8 = (value: unknown) => integerField(value, "u8");
      const u32 = (value: unknown) => integerField(value, "u32");
      const u64 = (value: unknown) => integerField(value, "u64");
      const usize = (value: unknown) => integerField(value, "usize");
      const stringField = (value: unknown): string => {
        if (typeof value === "string") return value;
        throw `invalid type: ${serdeType(value)}, expected a string`;
      };
      const booleanField = (value: unknown): boolean => {
        if (typeof value === "boolean") return value;
        throw `invalid type: ${serdeType(value)}, expected a boolean`;
      };
      const floatField = (value: unknown): number => {
        if (typeof value === "number") return Math.fround(value);
        throw `invalid type: ${serdeType(value)}, expected f32`;
      };
      const namedFields = <Decoders extends Record<string, (value: unknown) => unknown>>(
        fields: Record<string, unknown>, decoders: Decoders, nonNullable: readonly (keyof Decoders)[],
      ) => {
        const decoded: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fields)) {
          if (Object.hasOwn(decoders, key) && (value !== null || nonNullable.includes(key))) {
            decoded[key] = decoders[key](value);
          }
        }
        return decoded as { [Key in keyof Decoders]?: ReturnType<Decoders[Key]> };
      };
      const automationTarget = (value: unknown): AutomationTarget => {
        const fields = namedFields(record(value), {
          type: stringField, channel: u32, instrument: stringField, param: stringField,
        }, ["type", "channel"]);
        const type = required(fields.type, "type");
        const channel = required(fields.channel, "channel");
        if (type === "channelVolume" || type === "channelPan") return { type, channel };
        if (type === "instrumentParam") {
          return { type, channel, instrument: required(fields.instrument, "instrument"), param: required(fields.param, "param") };
        }
        throw `unknown variant \`${type}\`, expected one of \`channelVolume\`, \`channelPan\`, \`instrumentParam\``;
      };
      const automationPoints = (value: unknown): CurvePoint[] => {
        if (!Array.isArray(value)) throw `invalid type: ${serdeType(value)}, expected at most 16384 entries`;
        return value.map((entry: unknown, index): CurvePoint => {
          if (index === maxCurvePoints) throw "arrangement list limit exceeded";
          const point = record(entry);
          let tick: number | undefined, pointValue: number | undefined, mode: CurvePoint["mode"] | undefined;
          for (const key of Object.keys(point)) {
            if (key === "tick") tick = u64(point[key]);
            else if (key === "value") pointValue = floatField(point[key]);
            else if (key === "mode") {
              const segment = stringField(point[key]);
              if (segment !== "linear" && segment !== "hold") {
                throw `unknown variant \`${segment}\`, expected \`linear\` or \`hold\``;
              }
              mode = segment;
            }
          }
          const decoded = { tick: required(tick, "tick"), value: required(pointValue, "value"), mode: required(mode, "mode") };
          if (++requestedAutomationPoints > maxTotalPoints) throw "total automation point limit exceeded";
          return decoded;
        });
      };
      const contentFields = {
        type: stringField, pattern: u32, offsetTick: u32, lengthTicks: u64,
        asset: u32, sourceStart: u64, sourceEnd: u64, gain: floatField, reverse: booleanField, fadeIn: u64, fadeOut: u64,
        target: automationTarget, priority: u32, points: automationPoints,
      };
      const decodeContent = (value: unknown): ClipContent => {
        const fields = namedFields(record(value), contentFields, ["type"]);
        const type = required(fields.type, "type");
        if (type === "pattern") {
          return {
            type, pattern: required(fields.pattern, "pattern"),
            offsetTick: required(fields.offsetTick, "offsetTick"), lengthTicks: required(fields.lengthTicks, "lengthTicks"),
          };
        }
        if (type === "audio") {
          return {
            type, asset: required(fields.asset, "asset"), sourceStart: required(fields.sourceStart, "sourceStart"),
            sourceEnd: required(fields.sourceEnd, "sourceEnd"), gain: required(fields.gain, "gain"),
            reverse: required(fields.reverse, "reverse"), fadeIn: required(fields.fadeIn, "fadeIn"),
            fadeOut: required(fields.fadeOut, "fadeOut"),
          };
        }
        if (type !== "automation") throw `unknown variant \`${type}\`, expected one of \`pattern\`, \`audio\`, \`automation\``;
        return {
          type, target: required(fields.target, "target"), priority: required(fields.priority, "priority"),
          offsetTick: required(fields.offsetTick, "offsetTick"), lengthTicks: required(fields.lengthTicks, "lengthTicks"),
          points: required(fields.points, "points"),
        };
      };
      const regionFields = { startTick: u64, endTick: u64, enabled: booleanField };
      const decodeRegion = (value: unknown): LoopRegion => {
        // Native deserializes LoopRegion directly, so it also accepts the struct's tuple form.
        if (Array.isArray(value)) {
          if (value.length !== 3) throw `invalid length ${value.length}, expected struct LoopRegion with 3 elements`;
          return { startTick: u64(value[0]), endTick: u64(value[1]), enabled: booleanField(value[2]) };
        }
        const fields = namedFields(record(value), regionFields, ["startTick", "endTick", "enabled"]);
        return {
          startTick: required(fields.startTick, "startTick"),
          endTick: required(fields.endTick, "endTick"),
          enabled: required(fields.enabled, "enabled"),
        };
      };
      const editFields = {
        kind: stringField, name: stringField, color: u8, track: u32, trackOperation: usize,
        mute: booleanField, muted: booleanField, startTick: u64, content: decodeContent, clip: u32,
        tick: u64, audioFirstFrames: u64, asset: u32, points: automationPoints, target: automationTarget,
        priority: u32, region: decodeRegion, clips: (value: unknown) => {
          if (!Array.isArray(value) || value.length > 100_000) throw "Invalid clip selection";
          return value.map(id => u32(id));
        },
      };
      // Native streams all supplied EditFields before selecting an operation or checking its stamp.
      const decoded = operations.map((rawOperation: unknown, index): ArrangementEdit => {
        if (index === 100_000) throw "Arrangement operation limit";
        const op = record(rawOperation);
        const fields = namedFields(op, editFields, ["kind"]);
        const kind = required(fields.kind, "kind");
        switch (kind) {
          case "createTrack":
            return { kind, name: required(fields.name, "name"), color: required(fields.color, "color") };
          case "setTrack":
            return { kind, track: required(fields.track, "track"), name: required(fields.name, "name"),
              color: required(fields.color, "color"), mute: required(fields.mute, "mute") };
          case "deleteTrack":
            return { kind, track: required(fields.track, "track") };
          case "createClip":
            return { kind, track: required(fields.track, "track"), name: required(fields.name, "name"),
              startTick: required(fields.startTick, "startTick"), muted: required(fields.muted, "muted"),
              content: required(fields.content, "content") };
          case "createClipOnCreatedTrack":
            return { kind, trackOperation: required(fields.trackOperation, "trackOperation"), name: required(fields.name, "name"),
              startTick: required(fields.startTick, "startTick"), muted: required(fields.muted, "muted"),
              content: required(fields.content, "content") };
          case "move":
          case "copy":
            return { kind, clip: required(fields.clip, "clip"), track: required(fields.track, "track"),
              startTick: required(fields.startTick, "startTick") };
          case "slice":
            return { kind, clip: required(fields.clip, "clip"), tick: required(fields.tick, "tick"),
              audioFirstFrames: fields.audioFirstFrames ?? null };
          case "resize":
            return { kind, clip: required(fields.clip, "clip"), startTick: required(fields.startTick, "startTick"),
              content: required(fields.content, "content") };
          case "setClip":
            return { kind, clip: required(fields.clip, "clip"), name: required(fields.name, "name"), muted: required(fields.muted, "muted") };
          case "setAutomationPoints":
            return { kind, clip: required(fields.clip, "clip"), points: required(fields.points, "points") };
          case "bringAutomationToFront":
          case "sendAutomationToBack":
            return { kind, clips: required(fields.clips, "clips") };
          case "setAutomationClip":
            return { kind, clip: required(fields.clip, "clip"), target: required(fields.target, "target"),
              priority: required(fields.priority, "priority") };
          case "deleteClip":
          case "makeUnique":
            return { kind, clip: required(fields.clip, "clip") };
          case "deleteAudioAsset":
            return { kind, asset: required(fields.asset, "asset") };
          case "createPattern":
            return { kind, name: required(fields.name, "name") };
          case "setLoop":
            return { kind, region: op.region === null ? null : required(fields.region, "region") };
          default:
            throw "Unknown arrangement operation";
        }
      });
      workspaceStamp(args); saveActivePattern();
      if (s.project.patternClips?.length) throw "Legacy clip records are outside the finite playlist fixture";
      const before = s.project.arrangement ?? emptyArrangement();
      const arrangement = cloneArrangement(before);
      const candidate: Project = { ...s.project, arrangement };
      const addedPatterns = new Map<number, PatternEntry>();
      const sourcePattern = (id: number) => addedPatterns.get(id) ?? patternBank.get(id);
      let next = candidate.nextId;
      const issued = new Set([...candidate.channels.map(c => c.id), ...patternBank.keys(), ...arrangementIds(arrangement)]);
      const ids: number[] = [], tracksByOperation = new Map<number, number>();
      const allocate = () => { while (next < 0xffffffff && issued.has(next)) next++; if (next >= 0xffffffff) throw "Project ids exhausted"; const id = next++; issued.add(id); return id; };
      const patternContent = (value: ClipContent): PatternContent => {
        if (value.type !== "pattern") throw "Only pattern content is supported by this finite fixture";
        const pattern = int(value.pattern, 0xffffffff), offsetTick = int(value.offsetTick), lengthTicks = int(value.lengthTicks);
        if (!sourcePattern(pattern) || lengthTicks < 1) throw "Invalid pattern source or length";
        return { type: "pattern", pattern, offsetTick, lengthTicks };
      };
      const audioContent = (value: ClipContent): AudioContent => {
        if (value.type !== "audio") throw "Resize must preserve the source, target and layer";
        return { type: "audio", asset: int(value.asset, 0xffffffff), sourceStart: safeUint(value.sourceStart),
          sourceEnd: safeUint(value.sourceEnd), gain: value.gain, reverse: value.reverse,
          fadeIn: safeUint(value.fadeIn), fadeOut: safeUint(value.fadeOut) };
      };
      const assignAutomationPriority = (content: MockClipContent) => {
        if (content.type === "automation") content.priority = allocate();
      };
      const audioAssets = new Map(arrangement.audioAssets.map(asset => [asset.id, asset]));
      const bpm = Math.fround(candidate.bpm);
      const track = (value: unknown) => {
        const id = int(value, 0xffffffff);
        if (!arrangement.tracks.some(t => t.id === id)) throw `Unknown track ${id}`;
        return id;
      };
      const clip = (value: unknown) => {
        const id = int(value, 0xffffffff);
        const result = arrangement.clips.find(c => c.id === id);
        if (!result) throw `Unknown clip ${id}`;
        return result;
      };
      decoded.forEach((op, index) => {
        if (op.kind === "setLoop") {
          if (op.region === null) arrangement.loopRegion = null;
          else {
            const bounds = op.region;
            const startTick = int(bounds.startTick), endTick = int(bounds.endTick);
            if (startTick >= endTick) throw "Invalid loop region";
            arrangement.loopRegion = { startTick, endTick, enabled: bounds.enabled };
          }
        } else if (op.kind === "createTrack") {
          const id = allocate(); arrangement.tracks.push({ id, name: op.name, color: int(op.color, 5), mute: false }); ids.push(id); tracksByOperation.set(index, id);
        } else if (op.kind === "createClip" || op.kind === "createClipOnCreatedTrack") {
          const target = op.kind === "createClip" ? track(op.track) : tracksByOperation.get(int(op.trackOperation, 100_000));
          if (target === undefined) throw "Track must refer to an earlier CreateTrack";
          const content = op.content.type === "automation" ? op.content : patternContent(op.content);
          const id = allocate();
          assignAutomationPriority(content);
          const startTick = content.type === "automation" ? safeUint(op.startTick) : int(op.startTick);
          arrangement.clips.push({ id, track: target, name: op.name, startTick, muted: op.muted, content }); ids.push(id);
        } else if (op.kind === "move" || op.kind === "copy") {
          const destination = track(op.track);
          const source = clip(op.clip);
          const start = source.content.type === "pattern" ? int(op.startTick) : safeUint(op.startTick);
          if (op.kind === "copy") {
            const copy = { ...source, content: { ...source.content }, id: allocate(), track: destination, startTick: start };
            assignAutomationPriority(copy.content);
            if (source.content.type === "automation" && copy.content.type === "automation") {
              source.content.sourceId ??= copy.id;
              copy.content.sourceId = source.content.sourceId;
            }
            arrangement.clips.push(copy); ids.push(copy.id);
          }
          else { source.track = destination; source.startTick = start; }
        } else if (op.kind === "slice") {
          const source = clip(op.clip), left = source.content;
          const tick = left.type === "pattern" ? int(op.tick) : safeUint(op.tick), cut = tick - source.startTick;
          let rightContent: typeof left;
          if (left.type === "audio") {
            if (cut <= 0) throw "Slice must be inside clip";
            if (op.audioFirstFrames == null) throw "Audio slice requires explicit source-frame count";
            const count = safeUint(op.audioFirstFrames), frames = left.sourceEnd - left.sourceStart;
            if (frames < 0) throw "Invalid source bounds";
            if (count === 0 || count >= frames) throw "Audio cut must partition source frames";
            const asset = audioAssets.get(left.asset);
            if (!asset) throw "Unknown audio asset";
            if (cut !== Math.ceil(count / asset.sourceRate * bpm * 960 / 60)) {
              throw "Audio cut tick must equal start plus ceil(source frames × BPM × 960 / (source rate × 60))";
            }
            rightContent = { ...left, fadeIn: 0, fadeOut: Math.min(left.fadeOut, frames - count) };
            if (left.reverse) {
              const edge = left.sourceEnd - count;
              left.sourceStart = edge; rightContent.sourceEnd = edge;
            } else {
              const edge = left.sourceStart + count;
              left.sourceEnd = edge; rightContent.sourceStart = edge;
            }
            // Chronological fades stay at the outside, even when the source plays backwards.
            left.fadeIn = Math.min(left.fadeIn, count); left.fadeOut = 0;
          } else if (left.type === "automation") {
            if (cut <= 0) throw "Slice must be inside clip";
            if (op.audioFirstFrames != null || cut >= left.lengthTicks) throw "Invalid automation slice";
            const offsetTick = left.offsetTick + cut;
            if (offsetTick > 0xffffffff) throw "Source offset overflow";
            rightContent = { ...left, offsetTick, lengthTicks: left.lengthTicks - cut };
            left.lengthTicks = cut;
          } else {
            if (op.audioFirstFrames != null || cut <= 0 || cut >= left.lengthTicks) throw "Invalid musical slice";
            const period = sourcePattern(left.pattern)!.pattern.steps * STEP_TICKS;
            rightContent = { ...left, offsetTick: (left.offsetTick + cut) % period, lengthTicks: left.lengthTicks - cut };
            left.lengthTicks = cut;
          }
          const right = { ...source, id: allocate(), startTick: tick, content: rightContent };
          if (left.type === "automation" && rightContent.type === "automation") {
            left.sourceId ??= right.id;
            rightContent.sourceId = left.sourceId;
          }
          arrangement.clips.push(right); ids.push(right.id);
        } else if (op.kind === "resize") {
          const source = clip(op.clip);
          if (source.content.type === "audio") {
            const resized = audioContent(op.content);
            if (resized.asset !== source.content.asset) throw "Resize must preserve the source, target and layer";
            source.content = { ...source.content, ...resized }; source.startTick = safeUint(op.startTick);
          } else if (source.content.type === "automation") {
            const original = source.content;
            const resized = op.content;
            if (resized.type !== "automation") throw "Resize must preserve the source, target and layer";
            if (!sameAutomationTarget(original.target, resized.target) || original.priority !== resized.priority ||
              !sameCurve(original.points, resized.points)) throw "Resize must preserve the source, target and layer";
            const startTick = safeUint(op.startTick);
            if (resized.offsetTick !== original.offsetTick + (startTick - source.startTick)) {
              throw "Resize must preserve automation source phase";
            }
            source.startTick = startTick;
            source.content = { ...original, offsetTick: resized.offsetTick, lengthTicks: resized.lengthTicks };
          } else {
            const content = op.content;
            if (content.type !== "pattern") {
              throw "Resize must preserve the source, target and layer";
            }
            const resized = patternContent(content);
            if (source.content.pattern !== resized.pattern) throw "Resize cannot retarget its source";
            const duration = sourcePattern(source.content.pattern)!.pattern.steps * STEP_TICKS;
            const phase = ((source.content.offsetTick + int(op.startTick) - source.startTick) % duration + duration) % duration;
            if (resized.offsetTick !== phase) throw "Resize must preserve pattern source phase";
            source.content = resized; source.startTick = int(op.startTick);
          }
        } else if (op.kind === "setClip") {
          const source = clip(op.clip);
          source.name = op.name; source.muted = op.muted;
        } else if (op.kind === "bringAutomationToFront" || op.kind === "sendAutomationToBack") {
          const selected = new Set(op.clips.map(id => {
            const { content } = clip(id);
            if (content.type !== "automation") throw "Select existing automation clips to change their order.";
            return content.priority;
          }));
          const rows = arrangement.clips.flatMap(({ content, startTick }) => content.type === "automation"
            ? [{ content, startTick, end: startTick + content.lengthTicks }] : []);
          const wins = (rank: number) => selected.has(rank) === (op.kind === "bringAutomationToFront");
          const targets = new Map<string, typeof rows>();
          for (const row of rows) {
            const target = JSON.stringify(row.content.target);
            const group = targets.get(target) ?? [];
            group.push(row);
            targets.set(target, group);
          }
          for (const group of targets.values()) {
            let low = Infinity, high = -Infinity;
            for (const a of group) for (const b of group) {
              if (wins(a.content.priority) && !wins(b.content.priority) && a.content.priority < b.content.priority &&
                  a.startTick < b.end && b.startTick < a.end) {
                low = Math.min(low, a.content.priority);
                high = Math.max(high, b.content.priority);
              }
            }
            const slots = [...new Set(group.map(row => row.content.priority).filter(rank => rank >= low && rank <= high))].sort((a, b) => a - b);
            const order = [...slots].sort((a, b) => Number(wins(a)) - Number(wins(b)));
            const changes = new Map(order.map((rank, index) => [rank, slots[index]]));
            for (const { content } of group) content.priority = changes.get(content.priority) ?? content.priority;
          }
        } else if (op.kind === "setAutomationPoints" || op.kind === "setAutomationClip") {
          const source = clip(op.clip);
          const content = source.content;
          if (content.type !== "automation") throw `Clip ${source.id} is not an automation clip`;
          if (op.kind === "setAutomationPoints") {
            const replacement = op.points;
            const start = content.offsetTick, end = start + content.lengthTicks;
            if (end >= 2 ** 64) throw "Automation source range overflow";
            if (replacement.some(point => point.tick < start || point.tick >= end)) {
              throw `Clip ${source.id}: point is outside the automation source range`;
            }
            if (replacement.some((point, index) => index > 0 && replacement[index - 1].tick >= point.tick)) {
              throw `Clip ${source.id}: automation ticks must be strictly increasing`;
            }
            const original = content.points;
            if (sameCurve(original.filter(point => point.tick >= start && point.tick < end), replacement)) return;
            const merged = [
              ...original.filter(point => point.tick < start),
              ...replacement,
              ...original.filter(point => point.tick >= end),
            ];
            for (const { id, content: sibling } of arrangement.clips) {
              if (sibling.type === "automation" &&
                (id === source.id || (content.sourceId !== undefined && sibling.sourceId === content.sourceId))) sibling.points = merged;
            }
          } else {
            const { target, priority } = op;
            if (!sameAutomationTarget(content.target, target)) {
              const sibling = arrangement.clips.find(clip => clip !== source &&
                clip.content.type === "automation" && content.sourceId !== undefined && clip.content.sourceId === content.sourceId &&
                !sameAutomationTarget(clip.content.target, target));
              if (sibling) {
                throw `Clip ${source.id} shares its automation source with clip ${sibling.id} (${sibling.name}) on a different target; make it unique first.`;
              }
            }
            if (priority > next) throw `Clip ${source.id}: automation priority ${priority} exceeds the next available id ${next}`;
            content.target = target;
            content.priority = priority === next ? allocate() : priority;
            issued.add(content.priority);
          }
        } else if (op.kind === "deleteClip") {
          const source = clip(op.clip);
          arrangement.clips = arrangement.clips.filter(candidate => candidate.id !== source.id);
        } else if (op.kind === "makeUnique") {
          const target = clip(op.clip);
          if (target.content.type === "automation") {
            const sourceId = target.content.sourceId;
            if (sourceId !== undefined && arrangement.clips.some(clip => clip.id !== target.id &&
              clip.content.type === "automation" && clip.content.sourceId === sourceId)) delete target.content.sourceId;
            return;
          }
          if (target.content.type !== "pattern") throw "Only pattern content is supported by this finite fixture";
          const source = sourcePattern(target.content.pattern);
          if (!source) throw "Unknown pattern source";
          const id = allocate();
          addedPatterns.set(id, { pattern: { ...clone(source.pattern), id }, revision: 1, history: emptyHistory() });
          target.content.pattern = id;
          ids.push(id);
        } else {
          switch (op.kind) {
            case "setTrack":
            case "deleteTrack":
            case "deleteAudioAsset":
            case "createPattern":
              throw "This arrangement operation is outside the finite fixture";
            default: {
              const unhandled: never = op;
              throw `Unknown arrangement operation: ${JSON.stringify(unhandled)}`;
            }
          }
        }
      });
      if (arrangement.tracks.length > 256 || arrangement.clips.length > 100_000) throw "Arrangement bounds exceeded";
      const entityIds = new Set([
        ...candidate.channels.map(channel => channel.id), ...patternBank.keys(), ...addedPatterns.keys(),
        ...arrangement.tracks.map(track => track.id), ...arrangement.clips.map(clip => clip.id), ...audioAssets.keys(),
      ]);
      const layers = new Map<number, { target: AutomationTarget; start: number; end: number }[]>();
      for (const { content, startTick } of arrangement.clips) {
        if (content.type !== "automation") continue;
        if (content.priority === 0xffffffff) {
          throw "Invalid arrangement: bounds, identity, reference or native parameter range.";
        }
        if (entityIds.has(content.priority)) {
          throw `Automation priority ${content.priority} is already used by a project entity. Choose a different priority.`;
        }
        if (startTick + content.lengthTicks >= 2 ** 64) throw "automation end overflow";
        const fragments = layers.get(content.priority) ?? [];
        fragments.push({ target: content.target, start: startTick, end: startTick + content.lengthTicks });
        layers.set(content.priority, fragments);
      }
      for (const fragments of layers.values()) {
        fragments.sort((left, right) => left.start - right.start || left.end - right.end);
        if (fragments.some((item, index) => index > 0 &&
          (!sameAutomationTarget(item.target, fragments[index - 1].target) || fragments[index - 1].end > item.start))) {
          throw "Cut automation clips must move the same knob and stay apart. Copy a clip to create a new layer.";
        }
      }
      // Like validate_arrangement, check final clip geometry after the whole batch.
      let totalPoints = 0;
      for (const clip of arrangement.clips) {
        if (clip.content.type === "pattern") {
          if (clip.startTick + clip.content.lengthTicks > maxSongTicks) throw "Arrangement bounds exceeded";
        } else if (clip.content.type === "audio") {
          const { asset: id, sourceStart, sourceEnd, fadeIn, fadeOut, gain } = clip.content;
          const asset = audioAssets.get(id), frames = sourceEnd - sourceStart;
          const ticks = asset ? Math.ceil(frames / asset.sourceRate * bpm * 16) : 0;
          if (!asset || frames < 1 || sourceEnd > asset.sourceFrames || !(gain >= 0 && gain <= 2) ||
              fadeIn > frames || fadeOut > frames || clip.startTick >= maxSongTicks || clip.startTick + ticks > maxSongTicks) {
            throw `Clip ${clip.id} (${clip.name}): invalid track/source reference, bounds or automation value.`;
          }
        } else {
          const { target, offsetTick, lengthTicks, points } = clip.content;
          const channel = candidate.channels.find(channel => channel.id === target.channel);
          const spec = channel && target.type === "instrumentParam" && (channel.kind ?? "sampler") === target.instrument
            ? (target.instrument === "sampler" ? PARAMS : SYNTH_PARAMS).find(([id]) => id === target.param)
            : undefined;
          const min = target.type === "channelPan" ? -1 : target.type === "channelVolume" ? 0 : spec && Math.fround(spec[1]);
          const max = target.type === "channelPan" ? 1 : target.type === "channelVolume" ? 2 : spec && Math.fround(spec[2]);
          totalPoints += points.length;
          if (!channel || min === undefined || max === undefined || lengthTicks < 1 ||
            offsetTick + lengthTicks > maxSongTicks || clip.startTick + lengthTicks > maxSongTicks ||
            points.length > maxCurvePoints || totalPoints > maxTotalPoints || points.some((point, index) =>
              point.tick > maxSongTicks || (index > 0 && points[index - 1].tick > point.tick) ||
              !(point.value >= min && point.value <= max))) {
            throw `Clip ${clip.id} (${clip.name}): invalid track/source reference, bounds or automation value.`;
          }
        }
      }
      // Session treats consumed IDs as a change, even if the batch leaves the arrangement identical.
      if (next === candidate.nextId && JSON.stringify(before) === JSON.stringify(arrangement)) return arrangementReply(null, false, []);
      candidate.nextId = next;
      workspaceAdmit(candidate, true, [...allPatterns(), ...Array.from(addedPatterns.values(), entry => entry.pattern)]);
      clearWorkspaceRedo();
      const only = decoded.length === 1 ? decoded[0] : null;
      let patchIndex: number | undefined;
      if (only?.kind === "createClip" && only.content.type === "pattern") patchIndex = before.clips.length;
      else if (only?.kind === "move" || only?.kind === "resize" || only?.kind === "deleteClip") {
        const index = before.clips.findIndex(item => item.id === only.clip);
        if (before.clips[index]?.content.type === "pattern") patchIndex = index;
      }
      arrangementUndo.push({ order: historyOrder++, patchIndex, before, after: arrangement, addedPatterns: Array.from(addedPatterns.values(), entry => ({ initial: clone(entry.pattern) })) });
      for (const [id, entry] of addedPatterns) patternBank.set(id, entry);
      if (addedPatterns.size) patternsRevision++;
      s.project.arrangement = arrangement; s.project.nextId = next; pruneWorkspaceHistory(); changed();
      return { ...arrangementReply(null, true, ids),
        ...clipPatch(patchIndex, before.clips.length, patchIndex === undefined ? null : before.clips[patchIndex]?.id ?? null) };
    } catch (error) { return arrangementReply(null, false, [], String(error)); }
  };
  // Canonical RIFF/WAVE only: 44-byte header, 16-byte PCM fmt, then mono or stereo PCM16 data.
  // No metadata chunks; media.rs initializes tempo/key to null on import and preserves them on relink.
  const decodeAudio = (bytes: number[] | null | undefined, fromWorker: boolean): AudioSource => {
    const invalid = 'Media preparation failed: Decode("This file is not a sound Grooviq can open; use WAV, AIFF, FLAC, MP3 or OGG.")';
    if (!bytes || bytes.length < 44) throw invalid;
    const data = new DataView(Uint8Array.from(bytes).buffer);
    const channels = data.getUint16(22, true);
    const rate = data.getUint32(24, true);
    const frames = data.getUint32(40, true) / (channels * 2);
    if (data.getUint32(0) !== 0x52494646 || data.getUint32(8) !== 0x57415645 ||
        data.getUint32(12) !== 0x666d7420 || data.getUint32(16, true) !== 16 ||
        data.getUint16(20, true) !== 1 || data.getUint16(34, true) !== 16 ||
        data.getUint32(36) !== 0x64617461 || (channels !== 1 && channels !== 2) ||
        rate < 8000 || rate > 384000 || !Number.isInteger(frames) || frames < 1 ||
        44 + frames * channels * 2 !== bytes.length) throw invalid;
    return { bytes, data, rate, frames, channels, fromWorker };
  };
  const sameAudioBytes = (left: number[], right: number[]) =>
    left === right || (left.length === right.length && left.every((value, index) => value === right[index]));
  const retainedAudioSource = (bytes: number[]) => {
    const retained = [...audioSources.values()];
    for (const change of [...arrangementUndo, ...arrangementRedo]) {
      if (!("before" in change)) continue;
      if (change.media?.before) retained.push(change.media.before);
      if (change.media) retained.push(change.media.after);
    }
    // Match the worker's equal-byte reuse while a worker-decoded source is still owned.
    // Open decodes archive bytes separately from the worker.
    // This finite fixture does not model the worker's 32-entry FIFO eviction
    // (project/src/audio_assets.rs). An older live or history-owned source can still match here.
    return retained.find(source => source.fromWorker && sameAudioBytes(source.bytes, bytes));
  };
  const openArrangementMedia = () => {
    audioSources.clear();
    for (const asset of s.project.arrangement?.audioAssets ?? []) {
      const bytes = s.project.arrangementMedia?.[asset.id];
      if (asset.sample.file !== null && bytes) audioSources.set(asset.id, decodeAudio(bytes, false));
      else asset.sample.file = null;
    }
  };
  openArrangementMedia();

  const prepareAudio = async (
    args: CommandArgs<"audio_import"> | CommandArgs<"audio_relink">,
    target: { kind: "import"; track: number; startTick: number; name: string } | { kind: "relink"; asset: number },
  ) => {
    const { path, ticket } = args;
    const key = target.kind === "import" ? 0xffffffff : target.asset;
    let intent: MediaIntent | undefined;
    try {
      workspaceStamp(args);
      const recheck = () => workspaceStamp(
        Math.max(playlistChangedAt, historySteppedAt) <= args.revision && args.revision <= arrangementRevision
        ? { generation: args.generation, revision: arrangementRevision } : args);
      const original = s.project.arrangement ?? emptyArrangement();
      if (target.kind === "import") {
        if (!original.tracks.some(track => track.id === target.track) || target.startTick >= 38_400_000) {
          throw "Invalid import destination";
        }
      } else if (!original.audioAssets.some(asset => asset.id === target.asset)) {
        throw "Audio asset removed";
      }
      if (nextMediaRequest >= Number.MAX_SAFE_INTEGER) throw "Request identities exhausted";
      const request = nextMediaRequest++;
      if (!validMediaTicket(ticket)) throw "Invalid media ticket";
      if (cancelledMediaTickets.has(ticket)) throw "Media ticket cancelled";
      if (mediaTickets.has(ticket)) throw "Media ticket already in use";
      intent = { request, cancelled: false };
      mediaTickets.set(ticket, intent);
      const reading = mediaReadHolds.get(path);
      if (reading) await reading.promise;
      const file = files.get(path);
      if (!file) throw "No such file or directory (os error 2)";
      if (file.kind === "folder") throw "not a regular file";
      recheck();
      if (intent.cancelled || (latestMediaRequests.get(key) ?? 0) > request) {
        throw "Older or cancelled media request";
      }
      const old = pendingMedia.get(key);
      if (old) old.cancelled = true;
      latestMediaRequests.set(key, request);
      pendingMedia.set(key, intent);
      // Pause before the worker returns so cancellation here reaches receive().
      const held = mediaHolds.get(path);
      const decoded = held ? await held.promise : true;
      if (intent.cancelled) throw "Media preparation failed: Cancelled";
      const prepared = decodeAudio(decoded && file.kind === "sample" ? file.wav : undefined, true);
      const publishing = mediaPublicationHolds.get(path);
      if (publishing) await publishing.promise;
      recheck();
      if (intent.cancelled || pendingMedia.get(key) !== intent) throw "Media request cancelled or superseded";
      const before = s.project.arrangement ?? emptyArrangement();
      const arrangement = cloneArrangement(before);
      const candidate: Project = { ...s.project, arrangement };
      const name = path.split(/[/\\]/).at(-1) || "sample";
      const sample = { path: name, file: null };
      const createdIds: number[] = [];
      let asset: number;
      if (target.kind === "import") {
        const issued = new Set([
          ...candidate.channels.map(channel => channel.id), ...patternBank.keys(),
          ...arrangementIds(arrangement),
        ]);
        const allocate = () => {
          while (candidate.nextId < 0xffffffff && issued.has(candidate.nextId)) candidate.nextId++;
          if (candidate.nextId >= 0xffffffff) throw "Project ids exhausted";
          return candidate.nextId++;
        };
        asset = allocate();
        const clip = allocate();
        if (arrangement.audioAssets.length >= 4096 || arrangement.clips.length >= 100_000) {
          throw "Invalid arrangement: bounds, identity, reference or native parameter range.";
        }
        const ticks = (frames: number, rate: number) => Math.ceil(frames / rate * Math.fround(candidate.bpm) * 16);
        const end = target.startTick + ticks(prepared.frames, prepared.rate);
        if (end > 38_400_000) throw "The sound extends past the end of the Playlist. Drop it earlier.";
        const first = arrangement.tracks.findIndex(t => t.id === target.track);
        if (first < 0) throw "Import track removed";
        const rates = new Map(arrangement.audioAssets.map(a => [a.id, a.sourceRate]));
        const occupied = new Set<number>();
        for (const existing of arrangement.clips) {
          if (existing.startTick >= end || occupied.has(existing.track)) continue;
          const c = existing.content;
          const length = c.type === "audio" ? ticks(c.sourceEnd - c.sourceStart, rates.get(c.asset)!) : c.lengthTicks;
          if (existing.startTick + length > target.startTick) occupied.add(existing.track);
        }
        let track = arrangement.tracks.find((t, i) => i >= first && !occupied.has(t.id))?.id;
        if (track === undefined) {
          if (arrangement.tracks.length >= 256) {
            throw "The Playlist already has 256 tracks. Drop the sound on a free track or at a different time.";
          }
          track = allocate();
          arrangement.tracks.push({ id: track, name: `Track ${arrangement.tracks.length + 1}`, color: 0, mute: false });
        }
        arrangement.audioAssets.push({ id: asset, sample, sourceRate: prepared.rate, sourceFrames: prepared.frames,
          originalTempo: null, originalKey: null });
        arrangement.clips.push({ id: clip, track, name: target.name, startTick: target.startTick, muted: false,
          content: { type: "audio", asset, sourceStart: 0, sourceEnd: prepared.frames, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 } });
        createdIds.push(asset, clip);
      } else {
        asset = target.asset;
        const entry = arrangement.audioAssets.find(entry => entry.id === asset);
        if (!entry) throw "The missing audio was removed.";
        entry.sample = sample;
      }
      workspaceAdmit(candidate);
      const source = retainedAudioSource(prepared.bytes) ?? prepared;
      clearWorkspaceRedo();
      arrangementUndo.push({ order: historyOrder++, before, after: arrangement, addedPatterns: [],
        media: { asset, before: audioSources.get(asset), after: source } });
      s.project.arrangement = arrangement;
      s.project.nextId = candidate.nextId;
      audioSources.set(asset, source);
      pruneWorkspaceHistory();
      changed();
      return arrangementReply(request, true, createdIds);
    } catch (error) {
      return arrangementReply(intent?.request ?? null, false, [], String(error));
    } finally {
      if (intent && pendingMedia.get(key) === intent) pendingMedia.delete(key);
      if (intent && mediaTickets.get(ticket) === intent) mediaTickets.delete(ticket);
    }
  };

  const waveformSource = (generation: number, asset: number) => {
    if (generation !== s.generation) throw "Project replaced";
    const source = audioSources.get(asset);
    if (!source) throw "Audio is missing. Choose Find file…";
    return source;
  };
  const arrangementWaveform = async (args: Record<string, unknown>) => {
    const { generation, request, asset, start, end, bins } = args as Record<string, number>;
    const source = waveformSource(generation, asset);
    if (start >= end || end > source.frames || bins === 0 || bins > 16384 || bins > end - start) {
      throw "Invalid waveform range or bin count";
    }
    if (!Number.isSafeInteger(request)) throw "Invalid waveform identity";
    const held = waveformHolds.get(request);
    if (held) await held.promise;
    if (waveformSource(generation, asset) !== source) throw "Waveform source replaced; reload";
    // engine/src/waveform.rs::PeakPyramid::encode: WFP1, little-endian, 64-byte header.
    const packet = new DataView(new ArrayBuffer(64 + bins * 16));
    packet.setUint32(0, 0x31504657, true);
    packet.setUint32(4, asset, true);
    [generation, request, source.frames, start, end].forEach((value, index) =>
      packet.setBigUint64(8 + index * 8, BigInt(value), true));
    [source.rate, 2, bins, 0].forEach((value, index) => packet.setUint32(48 + index * 4, value, true));
    for (let bin = 0; bin < bins; bin++) {
      const from = start + Math.floor((end - start) * bin / bins);
      const to = start + Math.floor((end - start) * (bin + 1) / bins);
      let leftMin = Infinity, leftMax = -Infinity, rightMin = Infinity, rightMax = -Infinity;
      for (let frame = from; frame < to; frame++) {
        const offset = 44 + frame * source.channels * 2;
        const left = source.data.getInt16(offset, true) / 32768;
        const right = source.channels === 2 ? source.data.getInt16(offset + 2, true) / 32768 : left;
        leftMin = Math.min(leftMin, left); leftMax = Math.max(leftMax, left);
        rightMin = Math.min(rightMin, right); rightMax = Math.max(rightMax, right);
      }
      [leftMin, leftMax, rightMin, rightMax].forEach((peak, index) =>
        packet.setFloat32(64 + bin * 16 + index * 4, peak, true));
    }
    return packet.buffer;
  };

  const seekArrangementTransport = (args: CommandArgs<"arrangement_seek">): CommandReply<"arrangement_seek"> => {
    try {
      workspaceStamp(args);
      if (workspaceRefusal !== null) { const error = workspaceRefusal; workspaceRefusal = null; throw error; }
      if (s.project.playMode !== "song") throw "Seek requires Song mode";
      let tick = args.tick;
      if (!Number.isSafeInteger(tick) || tick < 0) throw "Invalid seek tick";
      const arrangement = s.project.arrangement;
      const loop = arrangement?.loopRegion;
      if (loop?.enabled) tick = Math.max(loop.startTick, Math.min(loop.endTick - 1, tick));
      const end = Math.max(0, ...(arrangement?.clips ?? []).map(c => c.startTick + (c.content.type === "pattern" ? c.content.lengthTicks : 0)));
      if (tick > end) throw "Seek outside Song extent";
      admittedSeekId += 1n;
      queuedSeek = { tick, id: admittedSeekId };
      if (!seekApplicationHeld) applySeeks();
      return { status: "admitted", generation: s.generation, revision: arrangementRevision, seekId: admittedSeekId.toString() };
    } catch (error) { return { status: "refused", message: String(error) }; }
  };
  const nativeArrangementOnly = () => { throw "Arrangement/media commands are not simulated by this browser fixture; use native offline acceptance."; };
  const unknownSoundFolder = () => { throw "unknownFolder"; };
  const nativeMixerOnly = () => { throw "Mixer commands require a generated mixer fixture or native offline acceptance."; };
  const liveMixer = () => {
    if (!seed.liveMixer || !s.project.mixer) return nativeMixerOnly();
    return s.project.mixer;
  };
  const mixerSnapshot = (): MixerSnapshot => ({
    generation: s.generation, revision: arrangementRevision, mixer: liveMixer(),
    sources: [], effects: [], unsupported: {}, routeInputs: null,
  });
  const faderValue = (track: number, field: string) => {
    const row = liveMixer().tracks.find(t => t.id === track);
    if (!row) throw "Missing mixer track";
    return field === "pan" ? row.pan : row.level === "silence" ? -60 : row.level.db;
  };
  const releaseFader = ({ generation, track, field, value }: RawArgs) => {
    if (generation !== s.generation || typeof track !== "number" || typeof value !== "number"
      || (field !== "level" && field !== "pan")) throw "Invalid release";
    const before = faderValue(track, field);
    const apply = (amount: number) => {
      const mixer = liveMixer();
      s.project.mixer = { ...mixer, mode: "routed", tracks: mixer.tracks.map(t =>
        t.id !== track ? t : field === "pan" ? { ...t, pan: amount }
          : { ...t, level: amount === -60 ? "silence" : { db: amount } }) };
    };
    const key = track + ":" + field;
    if (faderHolds.get(key) === value) faderHolds.delete(key);
    if (before !== value) {
      apply(value);
      remember({ label: "Mixer", apply: undo => apply(undo ? before : value) });
      changedWithoutPlaylistPages();
    }
    return { status: "applied", changed: before !== value, createdIds: [], message: null, state: mixerSnapshot() };
  };
  type RawArgs = Record<string, unknown>;
  type RawHandler = (args: RawArgs) => unknown;
  type MockCommands = {
    [K in keyof CommandMap]: (args: CommandMap[K]["args"]) =>
      CommandMap[K]["reply"] | Promise<CommandMap[K]["reply"]>;
  } & Record<keyof DeferredCommands | `plugin:${string}`, RawHandler>;

  // The browser exercises ownership and refusal. Native Session replay owns the DSP and note writer.
  let samplerSerial = 0n;
  let writePlan: { ticket: string; stamp: string; revision: string; fixture: SamplerWriteFixture } | null = null;
  let analysis: { ticket: string; channel: number; source: string; timing: string; oneShot: boolean; started: boolean } | null = null;
  let planned: { action: SamplerAction["kind"]; ticket: string; stamp: string; affectedNotes: number; recipe: SamplerRecipe | null } | null = null;
  let audition: { channel: number; token: string; instance: string } | null = null;
  const samplerSource = (stamp: string) => stamp.split(":").slice(0, 3).join(":");
  const samplerTiming = () => JSON.stringify([s.project.bpm, s.project.timeSignature, s.project.key]);
  const editor = seed.samplerEditor;
  const editorSource = editor && samplerSource(trimView(editor.channel).stamp);
  // IPC object field order is immaterial. Array order (especially starts and triggers) is exact.
  const wireKey = (value: unknown) => JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  const playableKeys = (recipe: SamplerRecipe) => new Set(recipe.slices
    .filter((slice, i) => slice.start < recipe.end && (recipe.slices[i + 1]?.start ?? recipe.end) > recipe.start)
    .map(slice => slice.key));
  const affectedNotes = (state: SamplerView, recipe: SamplerRecipe | null) => {
    const before = state.recipe;
    const modeChanged = wireKey(before?.mode ?? { kind: "whole" }) !== wireKey(recipe?.mode ?? { kind: "whole" });
    // Fixture trims keep the key assignment. Count only notes whose slice enters or leaves the trim.
    const changedKeys = new Set<number>();
    if (before?.mode.kind === "slices" && recipe?.mode.kind === "slices") {
      const was = playableKeys(before);
      const now = playableKeys(recipe);
      for (const key of [...was, ...now]) if (was.has(key) !== now.has(key)) changedKeys.add(key);
    }
    if (!modeChanged && !changedKeys.size) return 0;
    return allPatterns().reduce((n, p) => n + p.notes.filter(note =>
      note.channel === state.channel && (modeChanged || changedKeys.has(note.key ?? 60))).length, 0);
  };
  const samplerView = (channel: number): SamplerView => {
    const row = s.project.channels[channelIndex(channel)];
    const trim = trimView(channel);
    return { channel, trim, name: row.name, bpm: s.project.bpm, ...s.project.timeSignature, rate: trim.frames === null ? null : 48000,
      pattern: s.project.pattern.id, revision: String(arrangementRevision), recipe: row.recipe ?? null, quarantined: false };
  };
  const samplerCommand = async (request: SamplerRequest): Promise<SamplerReply> => {
    if (request.kind === "stop" || request.kind === "progress") {
      const { token } = request;
      if (audition?.token === token && request.kind === "stop") audition = null;
      if (audition && (!s.project.channels.some(c => c.id === audition?.channel) ||
        samplerSource(trimView(audition.channel).stamp) !== audition.instance)) audition = null;
      return { state: null, result: { kind: "preview", token, position: audition?.token === token ? 0 : null } };
    }
    const channel = request.kind === "view" ? request.channel : request.target.channel;
    const stale = "This sound has changed in the meantime. Nothing was applied. Try again.";
    const refused = (message: string, state: SamplerView | null): SamplerReply => ({ state, result: { kind: "refused", message } });
    if (request.kind === "view" && request.generation !== s.generation) return refused(stale, null);
    if ((request.kind === "apply" || request.kind === "write") && request.decision === "discard") {
      const { stamp } = request.target;
      if (request.kind === "apply" && planned?.ticket === request.ticket && planned.stamp === stamp) planned = null;
      if (request.kind === "write" && writePlan?.ticket === request.ticket && writePlan.stamp === stamp) writePlan = null;
      let state = null;
      try { state = samplerView(channel); } catch { /* The channel may be gone. */ }
      return { state, result: { kind: "current" } };
    }
    let state: SamplerView;
    try { state = samplerView(channel); } catch { return refused(stale, null); }
    const done = (result: SamplerResult): SamplerReply => ({ state, result });
    if (request.kind === "view") return done({ kind: "current" });
    const { stamp } = request.target;
    if (request.kind === "cancelAnalysis") {
      if (analysis?.ticket === request.ticket && analysis.channel === channel) analysis = null;
      return done({ kind: "current" });
    }
    if (stamp !== state.trim.stamp) return refused(stale, state);
    const source = samplerSource(stamp);
    const replay = editor?.channel === channel && editor.frames === state.trim.frames && editorSource === source ? editor : null;
    const ticket = () => String(++samplerSerial);
    switch (request.kind) {
      case "prepareAnalysis":
        analysis = { ticket: ticket(), channel, source, timing: samplerTiming(), oneShot: request.oneShot, started: false };
        return done({ kind: "analysisReady", ticket: analysis.ticket });
      case "analyse": {
        const job = analysis;
        if (!job || job.ticket !== request.ticket || job.channel !== channel || job.started ||
            job.source !== source || job.timing !== samplerTiming()) return refused(stale, state);
        if (!state.trim.frames) return refused("Choose Find file… for this sound first.", state);
        job.started = true;
        const held = samplerHolds.get(request.ticket);
        if (held) await held.promise;
        try { state = samplerView(channel); } catch { return refused(stale, null); }
        if (analysis !== job || job.source !== samplerSource(state.trim.stamp) || job.timing !== samplerTiming()) return refused(stale, state);
        const native = replay?.analysis;
        if (native && !job.oneShot && !s.project.key && native.bpm === state.bpm &&
            native.beats === state.beats && native.unit === state.unit &&
            native.filename === fileName(s.project.channels[channelIndex(channel)].sample ?? "")) {
          return done({ ...clone(native.result), ticket: request.ticket });
        }
        return done({ kind: "analysed", ticket: request.ticket, suggestions: { hits: [], omitted: 0, tempo: null, key: null, shift: null } });
      }
      case "plan": {
        const { action } = request;
        const end = state.trim.frames;
        planned = writePlan = null;
        const gestures = replay?.gestures;
        const step = gestures?.steps.find(g =>
          wireKey(g.action) === wireKey(action) &&
          wireKey(g.from === null ? null : gestures.recipes[g.from]) === wireKey(state.recipe));
        let recipe: SamplerRecipe | null;
        if (action.kind === "original") {
          recipe = null;
        } else if (action.kind === "level") {
          if (!end) return refused("Choose Find file… for this sound first.", state);
          const level = Math.fround(action.gain);
          if (!(level > 0 && level <= 10000)) return refused("Check the sampler settings and One assignment.", state);
          recipe = state.recipe ? { ...state.recipe, level } : {
            mode: { kind: "whole" }, start: 0, end, fadeIn: 0, fadeOut: 0, tempo: null, key: null, level,
            slices: [{ start: 0, trigger: 0, key: 60, settings: { slice: "0", gain: 1, cents: 0, muted: false, reverse: false, fadeOut: 0 } }],
          };
        } else if (gestures && step) {
          recipe = clone(gestures.recipes[step.to]);
        } else if (replay && action.kind === "trim" && state.recipe &&
            JSON.stringify({ ...state.recipe, start: 0, end }) === JSON.stringify(replay.cut.recipe)) {
          const trim = replay.trims.find(t => t.action.start === action.start && t.action.end === action.end);
          if (!trim) return refused("Use native sampler replay for this edit.", state);
          recipe = clone(trim.recipe);
        } else if (replay && action.kind === "settings" &&
            JSON.stringify(state.recipe) === JSON.stringify(replay.cut.recipe) &&
            action.values.length === replay.settings.action.values.length &&
            replay.settings.action.values.every((setting, i) =>
              Object.entries(setting).every(([key, value]) => action.values[i][key as keyof typeof setting] === value))) {
          recipe = clone(replay.settings.recipe);
        } else return refused("Use native sampler replay for this edit.", state);
        planned = { action: action.kind, ticket: ticket(), stamp, recipe, affectedNotes: affectedNotes(state, recipe) };
        return done({ kind: "planned", ticket: planned.ticket, recipe, affectedNotes: planned.affectedNotes });
      }
      case "apply": {
        if (planned?.ticket !== request.ticket || planned.stamp !== stamp) return refused(stale, state);
        const { recipe, action } = planned;
        if (planned.affectedNotes && request.decision !== "confirm") return refused("Confirm the changes first.", state);
        const count = planned.affectedNotes;
        planned = null;
        if (count !== affectedNotes(state, recipe)) return refused("The notes changed. Review the change and apply it again.", state);
        const before = state.recipe;
        if (JSON.stringify(before) === JSON.stringify(recipe)) return done({ kind: "current" });
        const mono = !before && recipe?.mode.kind === "slices";
        const voice = s.project.channels[channelIndex(channel)].sampler.voice_mode;
        const apply = (undo: boolean) => {
          const row = s.project.channels[channelIndex(channel)];
          row.recipe = (undo ? before : recipe) ?? undefined;
          if (mono) {
            if (undo && voice === undefined) delete row.sampler.voice_mode;
            else row.sampler.voice_mode = undo ? voice : 1;
          }
          invalidateTrim(channel);
        };
        apply(false);
        const label = !recipe ? "Original" : action === "recut" || action === "recutAs" ? "Slice map" :
          action === "triggers" ? "Slice timing" : action === "playback" ? "Keys" :
          before && (before.start !== recipe.start || before.end !== recipe.end) ? "Sample trim" :
          before?.level === recipe.level ? "Slice settings" : "Sample level";
        remember({ channel, label: label + " of " + state.name, apply });
        changed();
        state = samplerView(channel);
        return done({ kind: "applied", view: view() });
      }
      case "preview":
        if (!state.trim.frames) return refused("Choose Find file… for this sound first.", state);
        audition = { channel, token: ticket(), instance: samplerSource(stamp) };
        return done({ kind: "preview", token: audition.token, position: 0 });
      case "peaks":
        if (!state.trim.frames) return refused("Choose Find file… for this sound first.", state);
        if (request.start >= request.end || request.end > state.trim.frames || request.bins < 1 ||
            request.bins > 4096 || request.bins > request.end - request.start) {
          return refused("Invalid sampler waveform range or bin count.", state);
        }
        if (replay && request.start === replay.peaks.start && request.end === replay.peaks.end && request.bins === replay.peaks.bins) {
          return done({ kind: "peaks", pairs: clone(replay.peaks.pairs) });
        }
        return done({ kind: "peaks", pairs: Array.from({ length: request.bins }, () => [0, 0] as [number, number]) });
      case "planWrite": {
        const fixture = seed.samplerWrite;
        if (state.revision !== request.revision || state.revision !== "0" || s.generation !== 0) return refused(stale, state);
        if (!fixture || fixture.mode !== request.mode || fixture.channel !== channel) return refused("No native write fixture for this sound.", state);
        const { replacedNotes, addedNotes, newChannels, existingChannels, confirmation } = fixture;
        planned = null;
        writePlan = { stamp, revision: state.revision, ticket: ticket(), fixture };
        return done({ kind: "writePlanned", ticket: writePlan.ticket, replacedNotes, addedNotes, newChannels, existingChannels, confirmation });
      }
      case "write": {
        if (writePlan?.ticket !== request.ticket || writePlan.stamp !== stamp || writePlan.revision !== state.revision) return refused(stale, state);
        const { fixture } = writePlan;
        if (fixture.confirmation && request.decision !== "confirm") return refused("Confirm the changes first.", state);
        writePlan = null;
        for (const row of fixture.channels ?? []) {
          s.project.channels.push(clone(row));
          s.project.nextId = Math.max(s.project.nextId, row.id + 1);
        }
        editPattern(pattern => {
          pattern.notes = pattern.notes.filter(n => n.channel !== channel);
          let next = pattern.nextNoteId ?? 1;
          for (const note of fixture.notes) pattern.notes.push({ ...note, id: next++ });
          pattern.nextNoteId = next;
        });
        patternsRevision++;
        changed();
        state = samplerView(channel);
        return done({ kind: "applied", view: view() });
      }
    }
  };

  const commands = {
    arrangement_view: workspaceView,
    arrangement_edit: editArrangement,
    arrangement_history: (a) => stepProjectHistory(a),
    history_head: (a) => historyHead(a.undo),
    step_history_head: (a) => stepProjectHistory({ ...a, revision: arrangementRevision }, a.token),
    tempo_live: (a) => {
      sameProject(a.generation);
      reanchor();
      s.liveTempo = a.bpm == null ? null : clamp(a.bpm, bpmMin, bpmMax);
      return null;
    },
    arrangement_curve: arrangementCurve,
    audio_import: (a) => prepareAudio(a, { kind: "import", track: a.track, startTick: a.startTick, name: a.name }),
    audio_relink: (a) => prepareAudio(a, { kind: "relink", asset: a.asset }),
    audio_cancel: (a) => cancelMediaRequest(a.request),
    audio_cancel_ticket: (a) => cancelMediaTicket(a.ticket),
    arrangement_waveform: arrangementWaveform,
    arrangement_mode: workspaceMode,
    arrangement_loop: nativeArrangementOnly,
    arrangement_seek: seekArrangementTransport,
    mixer_delay: nativeMixerOnly,
    mixer_view: mixerSnapshot,
    mixer_edit: ({ requestJson }) => {
      const current = liveMixer();
      const { generation, revision, edit } = JSON.parse(String(requestJson));
      if (edit.kind !== "createTrack" || generation !== s.generation || revision !== arrangementRevision) return nativeMixerOnly();
      const id = current.nextTrackId;
      const row = { ...current.tracks[0], id, name: edit.name, output: edit.output, level: { db: 0 }, pan: 0, inserts: [] };
      const apply = (undo: boolean) => {
        const mixer = liveMixer();
        s.project.mixer = { ...mixer, nextTrackId: id + 1,
          tracks: undo ? mixer.tracks.filter(t => t.id !== id) : [...mixer.tracks, row] };
      };
      apply(false);
      remember({ label: "Add track", apply });
      changed();
      return { status: "applied", changed: true, createdIds: [{ kind: "track", id }], message: null, state: mixerSnapshot() };
    },
    mixer_fader_live: ({ generation, track, field, value }) => {
      if (s.generation !== generation) throw "Project replaced";
      faderValue(track, field);
      const key = track + ":" + field;
      if (value == null) faderHolds.delete(key);
      else faderHolds.set(key, value);
      return null;
    },
    mixer_fader_release: releaseFader,
    mixer_insert_detail: nativeMixerOnly,
    mixer_insert_meter: nativeMixerOnly,
    mixer_meter: () => seed.liveMixer ? null : nativeMixerOnly(),
    // Native menu state has no platform menu in this headless fixture.
    edit_history_enabled: () => null,
    // commands.rs
    audio_outputs: () => [SILENT_OUTPUT],
    audio_select: (a) => {
      if (a.id !== "default" && a.id !== SILENT_OUTPUT.id) throw `No output with the id "${String(a.id)}"`;
      s.audio.output = String(a.id);
      return null;
    },
    audio_settings: () => ({ ...s.audio }),
    audio_set_guard: (a) => {
      s.audio.guard = Boolean(a.on);
      return null;
    },
    test_tone: (a) => {
      s.tone = Boolean(a.on);
      return null;
    },
    synth_note: () => null,
    library_folders: () => ({ folders: [], restoring: false, ticket: "0", notice: null }),
    library_choose: () => null,
    library_clear_placement: () => null,
    library_commit_placement: () => { throw { kind: "invalidTicket" } satisfies PlacementFailure; },
    library_prepare_placement: ({ request }) => {
      if (!/^(0|[1-9][0-9]{0,19})$/.test(request.revision) || BigInt(request.revision) > 0xffff_ffff_ffff_ffffn) {
        throw { kind: "library", reason: "stale" } satisfies PlacementFailure;
      }
      if (!/^[0-9a-f]{32}$/.test(request.id)) throw { kind: "library", reason: "invalidId" } satisfies PlacementFailure;
      if (request.generation !== s.generation) throw { kind: "projectChanged" } satisfies PlacementFailure;
      const target = request.destination;
      if (target.kind === "swap" && view().channels.find(c => c.id === target.channel)?.sampleRevision !== target.sampleRevision) {
        throw { kind: "samplerChanged" } satisfies PlacementFailure;
      }
      if ((target.kind === "append" || target.kind === "hit") && s.project.channels.length >= MAX_CHANNELS) {
        throw { kind: "rackFull" } satisfies PlacementFailure;
      }
      if (target.kind === "hit") {
        const pattern = target.pattern === s.project.pattern.id ? s.project.pattern : patternBank.get(target.pattern)?.pattern;
        if (!pattern || target.step >= pattern.steps) throw { kind: "patternChanged" } satisfies PlacementFailure;
      }
      if (target.kind === "clip" && (target.startTick >= 38_400_000 ||
          !s.project.arrangement?.tracks.some(track => track.id === target.track))) {
        throw { kind: "trackChanged" } satisfies PlacementFailure;
      }
      throw { kind: "library", reason: "unknownFolder" } satisfies PlacementFailure;
    },
    library_cancel: unknownSoundFolder,
    library_contains: unknownSoundFolder,
    library_describe: unknownSoundFolder,
    library_preview: unknownSoundFolder,
    library_stop: () => null,
    library_refresh: unknownSoundFolder,
    library_remove: unknownSoundFolder,
    library_search: unknownSoundFolder,
    live_endpoint: () => ({ port: LIVE_PORT, token: "e2e" }),
    audio_log: () => seed.audioLog ?? [
      { id: 1, atMs: Date.now(), level: "warn", message: "Silent QA mode (mock engine): no audio device" },
    ],
    // project_cmds.rs
    pattern_list: () => patternsView(),
    pattern_edit: (a) => managePattern(a),
    project_view: () => view(),
    project_edit: (a) => {
      // session.rs `apply_in`: an edit made for a replaced project changes nothing.
      if (a.generation !== s.generation) return view();
      const kind = a.edit.kind;
      if (["toggleStep", "setStepVelocity", "clearStep", "setPatternLength", "setSwing"].includes(kind)) checkStamp(a.stamp);
      if (applyEdit(a.edit)) {
        if (["setChannelMix", "setSamplerParam", "setInstrumentParam", "setInstrumentParams", "setTempo",
          "loadSynthPreset", "setChoke", "setProjectKey", "toggleStep", "setStepVelocity", "clearStep", "setPatternLength"].includes(kind)) changedWithoutPlaylistPages();
        else changed();
      }
      return view();
    },
    channel_add: (a) => {
      // session.rs `add_channel_in`: checked after the file is read, at the change.
      const { path } = a;
      readSample(path);
      sameProject(a.generation);
      const p = s.project;
      if (p.channels.length >= MAX_CHANNELS) {
        throw `A project holds at most ${MAX_CHANNELS} channels; remove one to add another.`;
      }
      const id = nextChannelIdentity();
      const last = p.channels[p.channels.length - 1];
      return publishFreshChannel({
        id,
        name: stem(path) || "Sample",
        color: last ? (last.color + 1) % INKS : 0,
        sample: path,
        embedded: true,
        volume: 1,
        pan: 0,
        mute: false,
        solo: false,
        sampler: {},
      });
    },
    channel_duplicate: (a) => {
      sameProject(a.generation);
      workspaceStamp({ generation: a.generation, revision: arrangementRevision });
      const { channels, mixer } = s.project;
      const source = channels[channelIndex(a.channel)];
      if (channels.length >= MAX_CHANNELS) {
        throw `A project holds at most ${MAX_CHANNELS} channels; remove one to add another.`;
      }
      const id = nextChannelIdentity();
      const copy = { ...clone(source), id, name: (source.name.trim() ? source.name : "Instrument") + " copy" };
      const route = mixer?.sources.find((entry) => entry.source.channel === source.id);
      const next = mixer && route
        ? { ...mixer, sources: [...mixer.sources, { source: { channel: id }, destination: route.destination }] }
        : mixer;
      return { id, view: publishChannelAddition(copy, next) };
    },
    channel_set_sample: (a) => {
      const { path } = a;
      readSample(path);
      sameProject(a.generation);
      const c = s.project.channels[channelIndex(a.channel)];
      if (c.recipe && c.sample !== path) {
        const old = c.sample && files.get(c.sample);
        const replacement = files.get(path);
        if (!old || old.kind !== "sample" || !old.wav || replacement?.kind !== "sample" || !replacement.wav ||
            !sameAudioBytes(old.wav, replacement.wav)) throw "This sound has edits. Return to original first.";
      }
      const before = { sample: c.sample, embedded: c.embedded, frames: c.frames, decodeFailed: c.decodeFailed };
      const after = { sample: path, embedded: true, frames: undefined, decodeFailed: undefined };
      const apply = (undo: boolean) => {
        Object.assign(s.project.channels[channelIndex(a.channel)], undo ? before : after);
        invalidateTrim(a.channel, true);
      };
      apply(false);
      remember({ label: "Swap the sound of " + c.name, channel: a.channel, apply });
      changed();
      return view();
    },
    pattern_notes: () => encodeNotes(),
    notes_edit: (a) => editNotes(a.edit),
    channel_add_synth: (a) => {
      sameProject(a.generation);
      const { preset } = a;
      if (!PRESETS.includes(preset)) throw `There is no synth preset called "${preset}".`;
      const p = s.project;
      if (p.channels.length >= MAX_CHANNELS) {
        throw `A project holds at most ${MAX_CHANNELS} channels; remove one to add another.`;
      }
      const id = nextChannelIdentity();
      const last = p.channels[p.channels.length - 1];
      return publishFreshChannel({
        id,
        name: preset,
        color: last ? (last.color + 1) % INKS : 0,
        sample: null,
        volume: 1,
        pan: 0,
        mute: false,
        solo: false,
        sampler: {},
        kind: "synth",
        synth: presetValues(preset),
        preset,
        choke: 0,
      });
    },
    channel_note: (a) => (a.on ? liveOn(a.channel, a.key, a.velocity) : liveOff(a.channel, a.key, a.press)),
    automation_meter: (a) => {
      // Replay accepted native targets. Do not evaluate automation curves in the mock.
      const capture = automationCapture;
      if (!capture || !s.transport.playing || s.project.playMode !== "song" || a.generation !== s.generation ||
          capture.generation !== a.generation || capture.channel !== a.channel ||
          (a.instance != null && a.instance !== capture.instance) ||
          capture.appliedSeekId !== String(appliedSeekId)) return null;
      const channel = s.project.channels.find(c => c.id === a.channel);
      return channel && (channel.kind ?? "sampler") === capture.kind ? capture : null;
    },
    synth_meter: (a) => {
      if (a.generation !== s.generation) return null;
      const channel = s.project.channels.find((c) => c.id === a.channel && c.kind === "synth");
      if (!channel) return null;
      const instance = (s.generation + 1) * 100000 + channel.id;
      if (a.instance != null && a.instance !== instance) return null;
      if (s.livePaused) return synthObservation?.[0] === instance ? synthObservation : null;
      const sounding = [...s.live.keys()].some((key) => key.startsWith(`${channel.id}:`));
      const t = performance.now() / 1000;
      synthObservation = [instance, Math.floor(performance.now() * 48), sounding ? 0.5 : 0, sounding ? 0.5 : 0, sounding ? 1 : 0, sounding ? Math.sin(t) : 0, sounding ? 0.7 : 0, sounding ? 0.4 : 0, ...Array.from({ length: 256 }, (_, i) => sounding ? Math.sin(i / 10 + t * 9) * 0.4 : 0)];
      if (synthMotion) {
        synthObservation[1] = synthMotion.frames ?? synthObservation[1];
        synthObservation.splice(4, 4, synthMotion.voices, synthMotion.lfoValue, synthMotion.ampLevel, synthMotion.filterLevel);
      }
      synthObservation.push(synthMotion?.ampStage ?? (sounding ? 3 : 0), synthMotion?.filterStage ?? (sounding ? 3 : 0), synthMotion?.lfoPhase ?? (t % 1));
      return synthObservation;
    },
    sampler_command: ({ request }) => samplerCommand(request),
    sampler_trim_view: (a) => trimView(a.channel),
    sampler_trim_reset: (a) => trimMutation(a.channel, a.stamp),
    sampler_trim_undo: (a) => trimMutation(a.channel, a.stamp, a.token),
    channel_mix_live: ({ generation, channel, field, value }) => {
      sameProject(generation);
      const row = s.project.channels[channelIndex(channel)];
      if (field !== "volume" && field !== "pan") throw "Unknown channel mix control.";
      const held = heldMix.get(row) ?? {};
      if (value == null) delete held[field];
      else held[field] = field === "volume" ? clamp(value, 0, 2) : clamp(value, -1, 1);
      heldMix.set(row, held);
      return null;
    },
    channel_param_live: (a) => {
      sameProject(a.generation);
      const c = s.project.channels[channelIndex(a.channel)];
      const { spec, value } = instrumentParam(c, a.param, a.value ?? 0);
      const trim = c.kind !== "synth" && (a.param === "start" || a.param === "end");
      const stored = c.kind === "synth" ? c.synth : c.sampler;
      const restore = stored?.[spec[0]] ?? spec[3];
      s.liveParams.set(`${c.id}:${spec[0]}`, a.value == null ? restore : value);
      if (trim && a.value != null) invalidateTrim(c.id);
      return null;
    },
    channel_select: (a) => {
      const channel = a.channel ?? null;
      if (channel !== null) channelIndex(channel);
      if (s.selected !== channel) {
        for (const port of [...s.midi.players.keys()].sort()) midiReleasePlayer(port, true);
      }
      s.selected = channel;
      return null;
    },
    channel_waveform: (a) => {
      const c = s.project.channels[channelIndex(a.channel)];
      if (c.kind === "synth" || c.sample === null || missing(c)) throw `${c.name} has no sample to draw.`;
      // session.rs `waveform_peaks`: 1..=MAX_WAVEFORM_POINTS points.
      const points = clamp(a.points as number, 1, 16_384);
      const buf = new ArrayBuffer(points * 8);
      const v = new DataView(buf);
      for (let i = 0; i < points; i++) {
        const amp = Math.exp((-4 * i) / Math.max(1, points));
        v.setFloat32(i * 8, -amp, true);
        v.setFloat32(i * 8 + 4, amp, true);
      }
      return buf;
    },
    record_set: (a) => {
      const on = Boolean(a.on);
      if (!on) for (const press of [...s.recordOpen.keys()]) closeRecorded(press, ticksNow());
      // Switching recording off ends a running take; every switch on starts a new one.
      if (on || (s.recording && s.transport.playing)) s.take += 1;
      s.recording = on;
      return view();
    },
    metronome_set: (a) => {
      s.metronome = Boolean(a.on);
      return null;
    },
    // midi_cmds.rs: the list is what the last poll found, `midi_set_enabled` tells the UI only
    // when the switch moved (midi/hub.rs `set_enabled`).
    // Unique fixture port strings serve as both opaque IDs and display names.
    midi_inputs: () => s.midi.present.map((id) => ({ id, name: id, enabled: !s.midi.disabled.includes(id) })),
    midi_set_enabled: (a) => {
      const id = a.id;
      const was = !s.midi.disabled.includes(id);
      s.midi.disabled = s.midi.disabled.filter((n) => n !== id);
      if (!a.enabled) {
        s.midi.disabled.push(id);
        midiRetire(id);
      } else {
        midiAttach(id);
      }
      midiRetry();
      if (was !== Boolean(a.enabled)) emitEvent("midi-inputs-changed", null);
      return null;
    },
    // session.rs `preview_on`: the channel's live note on its preview key, recorded like any.
    channel_preview: (a) => {
      if (a.on) {
        const id = liveOn(a.channel, DEFAULT_KEY, DEFAULT_VELOCITY);
        s.previewPresses.add(id);
        s.previews.set(a.channel, true);
        return id;
      }
      liveOff(a.channel, DEFAULT_KEY, a.press);
      if (a.press != null) s.previewPresses.delete(a.press);
      const where = `${String(a.channel)}:${DEFAULT_KEY}`;
      if (![...s.previewPresses].some((p) => s.presses.get(p) === where)) s.previews.set(a.channel, false);
      return null;
    },
    transport_play: () => {
      if (s.transport.playing) return null;
      s.transport = { playing: true, startMs: performance.now(), startTicks: 0, held: null };
      return null;
    },
    transport_stop: () => {
      stopTransport();
      return null;
    },
    project_new: () => openProject(emptyProject(), null, false).view,
    project_open: (a) => {
      const f = files.get(a.path);
      if (!f) throw "No such file or directory (os error 2)";
      if (f.kind !== "project") throw "This is not a Grooviq project file.";
      return openProject(f.project, a.path, false);
    },
    project_save: () => saveTo(null),
    project_save_as: (a) => saveTo(a.path),
    project_export: async (a) => {
      const o = a.options;
      if (!(o.sampleRate >= exportRateMin && o.sampleRate <= exportRateMax)) {
        throw `The sample rate must be ${exportRateMin} Hz to ${exportRateMax} Hz.`;
      }
      if (!(o.loops >= 1 && o.loops <= exportLoopsMax)) throw `The pattern can play 1 to ${exportLoopsMax} times.`;
      if (s.export) throw "An export is already running.";
      const path = withExtension(a.path, "wav", true);
      // export.rs: written to `<path>.part`, renamed over `path` only when complete; a cancel
      // or an error deletes the part and leaves `path` as it was.
      const part = `${path}.part`;
      const job = { cancel: false };
      s.export = job;
      const total = seed.exportMs ?? 1500;
      const steps = 20;
      try {
        files.set(part, { kind: "text" });
        for (let i = 1; i <= steps; i++) {
          await new Promise((r) => setTimeout(r, total / steps));
          if (job.cancel) throw "The export was cancelled.";
          emitEvent("export-progress", i / steps);
          if (i === 1 && seed.holdExport) {
            await new Promise<void>((resolve) => { releaseExport = resolve; });
            releaseExport = null;
            if (job.cancel) throw "The export was cancelled.";
          }
        }
        files.set(path, { kind: "sample", seconds: 1 });
      } finally {
        files.delete(part);
        s.export = null;
      }
      const seconds = ((o.loops * s.project.pattern.steps * STEP_TICKS) / PPQ) * (60 / s.project.bpm);
      const sounding = s.project.pattern.notes.length > 0 && s.project.channels.length > 0;
      return {
        frames: Math.round(seconds * o.sampleRate),
        seconds,
        peakDb: sounding ? -3.2 : -120,
        clipped: 0,
      };
    },
    project_export_cancel: () => {
      if (s.export) s.export.cancel = true;
      return null;
    },
    autosave_status: () => ({ ...s.autosave }),
    recovery_status: () =>
      s.recovery ? { savedAt: s.recovery.savedAt, original: s.recovery.original } : null,
    recovery_restore: () => {
      const r = s.recovery;
      if (!r) throw "There is no project to recover.";
      s.recovery = null;
      return openProject(r.project, r.original, true);
    },
    recovery_discard: () => {
      s.recovery = null;
      return null;
    },
    app_pending_input: (a) => {
      if (a.generation === s.generation) s.pendingInput = a.pending === true;
      return null;
    },
    app_exit: () => {
      s.exitCount += 1;
      return null;
    },
    // Plugins.
    "plugin:dialog|open": (a) => {
      s.dialogCalls.push({ kind: "open", options: a.options });
      return s.dialogs.length ? s.dialogs.shift() : null;
    },
    "plugin:dialog|save": (a) => {
      s.dialogCalls.push({ kind: "save", options: a.options });
      return s.dialogs.length ? s.dialogs.shift() : null;
    },
    "plugin:event|listen": (a) => {
      const event = String(a.event);
      listeners.set(event, [...(listeners.get(event) ?? []), a.handler as number]);
      return a.handler;
    },
    "plugin:event|unlisten": (a) => {
      const event = String(a.event);
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((h) => h !== a.eventId),
      );
      return null;
    },
    "plugin:window|set_title": () => null,
  } satisfies MockCommands;

  /** session.rs `checked_key`. */
  const checkedKey = (key: unknown) => {
    if ((key as number) > 127) throw `Key ${String(key)} is outside 0 to 127.`;
    return key as number;
  };
  /** session.rs `live_note_on`, the one path of every live note (a key, a click, a preview): a
   * new press, sounding now and recorded while a take runs. */
  const liveOn = (channel: unknown, key: unknown, velocity: unknown) => {
    const c = s.project.channels[channelIndex(channel)];
    const k = checkedKey(key);
    const v = clamp(finite(velocity, "velocity"), 0, 1);
    const id = s.nextPress++;
    const where = `${c.id}:${k}`;
    s.presses.set(id, where);
    s.live.set(where, v);
    if (s.recording && s.transport.playing) s.recordOpen.set(id, { channel: c.id, key: k, tick: ticksNow(), velocity: v, take: s.take });
    return id;
  };
  /** session.rs `live_note_off`: the engine ends only the press the release names (of this
   * channel and key); a press it never made, or already ended, ends nothing. */
  const liveOff = (channel: unknown, key: unknown, id: unknown) => {
    const c = s.project.channels[channelIndex(channel)];
    const where = `${c.id}:${checkedKey(key)}`;
    if (id === null || id === undefined) throw "A release names the press it ends.";
    if (s.presses.get(id as number) !== where) return null;
    s.presses.delete(id as number);
    if (![...s.presses.values()].includes(where)) s.live.delete(where);
    closeRecorded(id as number, ticksNow());
    return null;
  };

  const midiTarget = () => s.project.channels.find((channel) => channel.id === s.selected);

  // hub.rs Player::release and Ledger::release: retire one owner, then send every accepted
  // press, oldest first, when no port still holds or sustains the key.
  const midiDisown = (port: string, key: number) => {
    const held = s.midi.keys.get(key);
    if (!held?.owners.delete(port) || held.owners.size) return;
    s.midi.keys.delete(key);
    const target = midiTarget();
    if (!target) return;
    const debt = s.midi.owed.get(target) ?? new Map<number, number[]>();
    const presses = debt.get(key) ?? [];
    presses.push(...held.presses);
    debt.set(key, presses);
    s.midi.owed.set(target, debt);
    midiPay(target, key);
  };

  // sink.rs ControllerSink::release/retry: retry by instance and by press ID. Only MIDI
  // admission stalls here. The fixture controls full/available explicitly, with no timer.
  const midiPay = (target: MockChannel, key: number) => {
    if (!s.project.channels.includes(target)) {
      s.midi.owed.delete(target);
      return;
    }
    if (s.midi.stalled) return;
    const debt = s.midi.owed.get(target);
    if (!debt) return;
    for (const press of debt.get(key) ?? []) liveOff(target.id, key, press);
    debt.delete(key);
    if (!debt.size) s.midi.owed.delete(target);
  };
  const midiRetry = () => {
    for (const [target, debt] of [...s.midi.owed].sort(([a], [b]) => a.id - b.id)) {
      for (const key of [...debt.keys()].sort((a, b) => a - b)) midiPay(target, key);
    }
  };

  const midiReleasePlayer = (port: string, includeDown: boolean) => {
    const player = s.midi.players.get(port);
    if (!player) return;
    const keys = [...player.held, ...(includeDown ? player.down : [])].sort((a, b) => a - b);
    player.held.clear();
    if (includeDown) player.down.clear();
    for (const key of keys) midiDisown(port, key);
  };
  const midiAttach = (port: string) => {
    if (s.midi.present.includes(port) && !s.midi.disabled.includes(port) && !s.midi.players.has(port)) {
      s.midi.players.set(port, midiPlayer());
    }
  };
  const midiRetire = (port: string) => {
    midiReleasePlayer(port, true);
    s.midi.players.delete(port);
  };
  const midiDiscardKeys = () => {
    // The graph cut these notes. Drop their ownership while keeping connected ports' pedals.
    s.midi.keys.clear();
    for (const player of s.midi.players.values()) {
      player.down.clear();
      player.held.clear();
    }
  };

  const midiMessage = (port: string, bytes: number[]) => {
    const [status, data, value] = bytes;
    const kind = status & 0xf0;
    const player = s.midi.players.get(port);
    if (!player || bytes.length !== 3 || !isInt(status, 255) || !isInt(data, 127) || !isInt(value, 127)) return null;

    let press = null;
    if (kind === 0x90 && value > 0) {
      const target = midiTarget();
      // A refused note-on never acquires ownership or changes an existing hold.
      if (target && !s.midi.stalled) {
        press = liveOn(target.id, data, value / 127);
        player.held.delete(data);
        player.down.add(data);
        const held = s.midi.keys.get(data) ?? { owners: new Set(), presses: [] };
        held.owners.add(port);
        held.presses.push(press);
        s.midi.keys.set(data, held);
      }
    } else if (kind === 0x80 || kind === 0x90) {
      if (player.down.delete(data)) {
        if (player.pedal) player.held.add(data);
        else midiDisown(port, data);
      }
    } else if (kind === 0xb0 && data === 64) {
      player.pedal = value >= 64;
      if (!player.pedal) midiReleasePlayer(port, false);
    } else if (kind === 0xb0 && (data === 120 || data === 123)) {
      midiReleasePlayer(port, true);
    } else {
      return null;
    }
    // hub.rs callback retries after every parsed message from an open port.
    midiRetry();
    return press;
  };

  // Argument types as serde reads them from the payload (the command signatures, `Edit`,
  // `ExportRequest`): a wrong type is refused before the command runs, as in the shell.
  type RawCheck = (v: unknown) => string | null;
  // Migrated fields require a declared validator type, and it must match exactly.
  type Check<T> = RawCheck & { readonly checkedType: (value: T) => T };
  // The marker is type-only. Require the validator's type at its declaration.
  const validator = <T>(check: RawCheck): Check<NoInfer<T>> => check as Check<T>;
  type Checks<T> = { [K in keyof T]-?: Check<T[K]> };
  type Checked<C> = C extends Check<infer T> ? T : never;
  const isInt = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
  const u8 = validator<number>((v) => (isInt(v, 255) ? null : `invalid value: ${JSON.stringify(v)}, expected u8`));
  const u32 = validator<number>((v) => (isInt(v, 0xffffffff) ? null : `invalid value: ${JSON.stringify(v)}, expected u32`));
  const insertMeterLease = (v: unknown) =>
    typeof v === "string" && v.length > 0 && v.length <= 20 && v[0] !== "0"
      && !/[^0-9]/.test(v) && BigInt(v) <= 0xffff_ffff_ffff_ffffn
      ? null : "expected canonical nonzero decimal u64 string";
  const wireU64 = validator<number>((v) => isInt(v, 2 ** 64) && Number(v) < 2 ** 64 ? null : "expected u64");
  // A u64 as JavaScript numbers carry it exactly (the presses the shell hands out stay far below).
  const u64 = validator<number>((v) => (isInt(v, Number.MAX_SAFE_INTEGER) ? null : `invalid value: ${JSON.stringify(v)}, expected u64`));
  // JSON has no NaN or infinity: they arrive as null.
  const f32 = validator<number>((v) => (typeof v === "number" && Number.isFinite(v) ? null : `invalid type: ${JSON.stringify(v ?? null)}, expected f32`));
  const bool = validator<boolean>((v) => (typeof v === "boolean" ? null : `invalid type: ${JSON.stringify(v ?? null)}, expected a boolean`));
  const str = validator<string>((v) => (typeof v === "string" ? null : `invalid type: ${JSON.stringify(v ?? null)}, expected a string`));
  const checkFields = (spec: Record<string, RawCheck>, v: unknown): string | null => {
    if (typeof v !== "object" || v === null) return "expected a map";
    for (const [key, check] of Object.entries(spec)) {
      const why = check((v as Record<string, unknown>)[key]);
      if (why) return `${key}: ${why}`;
    }
    return null;
  };
  const fields = <S extends Record<string, RawCheck>>(spec: S) =>
    validator<{ [K in keyof S]: Checked<S[K]> }>((v) => checkFields(spec, v));
  const nullable = <T>(check: Check<T>) => validator<T | null>((v) => v === null ? null : check(v));
  const list = <T>(check: Check<T>) => validator<T[]>((v) => {
    if (!Array.isArray(v)) return `invalid type: ${JSON.stringify(v ?? null)}, expected a sequence`;
    for (const item of v) {
      const why = check(item);
      if (why) return why;
    }
    return null;
  });
  const EDITS = {
    removeChannel: { channel: u32 },
    setChannelMix: { channel: u32, volume: f32, pan: f32, mute: bool, solo: bool },
    setSamplerParam: { channel: u32, param: str, value: f32 },
    toggleStep: { channel: u32, step: u32 },
    setStepVelocity: { channel: u32, step: u32, velocity: f32 },
    clearStep: { channel: u32, step: u32 },
    setPatternLength: { steps: u32 },
    setSwing: { swing: f32 },
    setTempo: { bpm: f32 },
    setTimeSignature: { beats: u8, unit: u8 },
    setInstrumentParam: { channel: u32, param: str, value: f32 },
    setInstrumentParams: { channel: u32, values: list(fields({ param: str, value: f32 })) },
    loadSynthPreset: { channel: u32, preset: str },
    setChoke: { channel: u32, group: u8 },
    setProjectKey: { key: nullable(fields({ root: u8, scale: str })) },
  } satisfies { [K in Edit["kind"]]: Checks<Omit<Extract<Edit, { kind: K }>, "kind">> };
  const optional = <T>(check: Check<T>) =>
    validator<T | null | undefined>((v) => v === null || v === undefined ? null : check(v));
  // Serde defaults missing keys on note edits but still rejects explicit nulls.
  const defaulted = <T>(check: Check<T>) =>
    validator<T | undefined>((v) => v === undefined ? null : check(v));
  const newNote = fields({ channel: u32, tick: u32, length: u32, key: u8, velocity: f32, slide: bool } satisfies Checks<NewNote>);
  const updateNoteChecks = {
    id: defaulted(u32), channel: u32, tick: u32, length: defaulted(u32), key: defaulted(u8),
    velocity: defaulted(f32), slide: defaulted(bool),
  } satisfies Checks<Note>;
  const updateNote = validator<Note>((v) => checkFields(updateNoteChecks, v));
  const notesEditFields = {
    generation: u64,
    patternId: u32,
    baseRevision: u32,
    add: defaulted(list(newNote)),
    update: defaulted(list(updateNote)),
    delete: defaulted(list(u32)),
  } satisfies Checks<NotesEdit>;
  const notesEditArg = validator<NotesEdit>((v) => checkFields(notesEditFields, v));
  const PATTERN_EDITS = {
    settle: {},
    create: { name: str },
    duplicate: { pattern: u32 },
    rename: { pattern: u32, name: str },
    select: { pattern: u32 },
    delete: { pattern: u32 },
    deleteWithClips: { pattern: u32, clipCount: u32, arrangementRevision: u64 },
    makeUnique: { clip: u32 },
  } satisfies { [K in PatternEdit["kind"]]: Checks<Omit<Extract<PatternEdit, { kind: K }>, "kind">> };
  const patternEditArg = validator<PatternEdit>((v) => {
    const kind = (v as { kind?: unknown } | null)?.kind;
    const check = typeof kind === "string" && Object.hasOwn(PATTERN_EDITS, kind)
      ? PATTERN_EDITS[kind as PatternEdit["kind"]]
      : undefined;
    return check ? checkFields(check, v) : `unknown variant ${JSON.stringify(kind ?? null)}`;
  });
  const edit = validator<Edit>((v) => {
    const kind = (v as { kind?: unknown } | null)?.kind;
    const check = typeof kind === "string" && Object.hasOwn(EDITS, kind) ? EDITS[kind as Edit["kind"]] : undefined;
    return check ? checkFields(check, v) : `unknown variant ${JSON.stringify(kind ?? null)}`;
  });
  const exportFormats = { pcm24: true, float32: true } satisfies Record<ExportFormat, true>;
  const exportFields = {
    sampleRate: u32,
    loops: u32,
    format: validator<ExportFormat>((v) => typeof v === "string" && Object.hasOwn(exportFormats, v)
      ? null
      : `unknown variant ${JSON.stringify(v ?? null)}, expected \`pcm24\` or \`float32\``),
    songRegion: validator<boolean | undefined>((v) => v === undefined ? null : bool(v)),
  } satisfies Checks<ExportRequest>;
  const exportOptions = validator<ExportRequest>((v) => checkFields(exportFields, v));
  type ArgChecks = {
    [K in keyof CommandMap as CommandMap[K]["args"] extends undefined ? never : K]:
      Checks<CommandMap[K]["args"]>;
  } & Partial<Record<keyof DeferredCommands, Record<string, RawCheck>>>;
  const playModes = { pattern: true, song: true } satisfies Record<PlayMode, true>;
  const playMode = validator<PlayMode>((v) =>
    typeof v === "string" && Object.hasOwn(playModes, v) ? null : "expected pattern or song");
  const loopRegion = fields({ startTick: wireU64, endTick: wireU64, enabled: bool } satisfies Checks<LoopRegion>);
  const soundRef = { root: u32, revision: str, id: str };
  // Placement never accepts a path, a supplied name or extra destination fields.
  const strictFields = (spec: Record<string, RawCheck>, value: unknown) => {
    const why = checkFields(spec, value);
    if (why) return why;
    return Object.keys(value as object).every((key) => Object.hasOwn(spec, key)) ? null : "unknown field";
  };
  const destinations = {
    append: {},
    hit: { pattern: u32, step: u32 },
    swap: { channel: u32, sampleRevision: str, confirmed: u32 },
    clip: { track: u32, startTick: u32 },
  } satisfies { [K in PlacementDestination["kind"]]: Checks<Omit<Extract<PlacementDestination, { kind: K }>, "kind">> };
  const destination = validator<PlacementDestination>((v) => {
    const kind = (v as { kind?: unknown } | null)?.kind;
    return typeof kind === "string" && Object.hasOwn(destinations, kind)
      ? strictFields({ kind: str, ...destinations[kind as PlacementDestination["kind"]] }, v)
      : "unknown placement destination";
  });
  const placement = { ...soundRef, generation: u64, destination } satisfies Checks<PlacementRequest>;
  const target = fields({ channel: u32, stamp: str });
  const choice: RawCheck = v => ["apply", "confirm", "discard"].includes(String(v)) ? null : "invalid decision";
  const samplerRequests = {
    view: { generation: u64, channel: u32 }, peaks: { target, start: u32, end: u32, bins: u32 }, prepareAnalysis: { target, oneShot: bool },
    analyse: { target, ticket: str }, cancelAnalysis: { target, ticket: str },
    plan: { target, action: (v: unknown) => (v as { kind?: string })?.kind === "level"
      ? checkFields({ gain: f32 }, v) : checkFields({ kind: str }, v) },
    planWrite: { target, revision: str, mode: str }, apply: { target, ticket: str, decision: choice },
    write: { target, ticket: str, decision: choice }, stop: { token: str }, progress: { token: str },
    preview: { target, repeat: bool, sound: (v: unknown) => (v as { kind?: string })?.kind === "originalKey"
      ? checkFields({ key: u8 }, v) : checkFields({ kind: str }, v) },
  } satisfies Record<SamplerRequest["kind"], Record<string, RawCheck>>;
  const samplerArg = validator<SamplerRequest>(v => {
    const kind = (v as { kind?: string })?.kind;
    return kind && Object.hasOwn(samplerRequests, kind)
      ? checkFields(samplerRequests[kind as SamplerRequest["kind"]], v) : "invalid sampler request";
  });
  const ARGS = {
    library_cancel: { root: u32 },
    library_clear_placement: { ticket: optional(u32) },
    library_commit_placement: { ticket: u32 },
    library_prepare_placement: { request: validator<PlacementRequest>((v) => strictFields(placement, v)) },
    library_contains: soundRef,
    library_describe: soundRef,
    library_preview: { ...soundRef, ticket: str },
    library_stop: { ticket: str },
    library_refresh: { root: u32 },
    library_remove: { root: u32 },
    library_search: { root: u32, revision: str, text: str, category: str, start: u32 },
    arrangement_view: { offset: u64, limit: u64 },
    arrangement_mode: { generation: u64, revision: u64, mode: playMode },
    arrangement_history: { generation: u64, revision: u64, undo: bool },
    history_head: { undo: bool },
    step_history_head: { generation: u64, undo: bool, token: str },
    tempo_live: { generation: u64, bpm: optional(f32) },
    arrangement_edit: { generation: u64, revision: u64, editsJson: str },
    arrangement_curve: { generation: u64, revision: u64, clip: u32 },
    arrangement_loop: { generation: u64, revision: u64, region: optional(loopRegion) },
    arrangement_seek: { generation: u64, revision: u64, tick: wireU64 },
    mixer_edit: { requestJson: str },
    mixer_fader_live: { generation: u64, track: u32, field: str, value: optional(f32) },
    mixer_fader_release: { generation: u64, track: u32, field: str, value: f32 },
    mixer_insert_detail: { generation: u64, revision: u64, track: u32, insert: u32 },
    mixer_insert_meter: {
      generation: u64,
      revision: u64,
      track: u32,
      insert: (v) => v === 0 ? "expected nonzero insert ID" : u32(v),
      lease: insertMeterLease,
      active: bool,
    },
    mixer_meter: { generation: u64, revision: u64, tracks: list(u32) },
    audio_import: { generation: u64, revision: u64, track: u32, startTick: u64, name: str, path: str, ticket: wireU64 },
    audio_relink: { generation: u64, revision: u64, asset: u32, path: str, ticket: wireU64 },
    audio_cancel: { request: wireU64 },
    audio_cancel_ticket: { ticket: wireU64 },
    arrangement_waveform: { generation: u64, asset: u32, start: u64, end: u64, bins: u64, request: wireU64 },
    sampler_command: { request: samplerArg },
    sampler_trim_view: { channel:u32 },
    sampler_trim_reset: { channel:u32,stamp:str },
    sampler_trim_undo: { channel:u32,stamp:str,token:str },
    audio_select: { id: str },
    audio_set_guard: { on: bool },
    test_tone: { on: bool },
    synth_note: { key: u8, on: bool },
    pattern_edit: { generation: u64, revision: u64, edit: patternEditArg },
    project_edit: { edit, generation: u64, stamp: optional(fields({ generation: u64, patternId: u32, revision: u32 })) },
    channel_add: { path: str, generation: u64 },
    channel_duplicate: { channel: u32, generation: u64 },
    channel_set_sample: { channel: u32, path: str, generation: u64 },
    channel_preview: { channel: u32, on: bool, press: optional(u64) },
    notes_edit: { edit: notesEditArg },
    channel_add_synth: { preset: str, generation: u64 },
    channel_note: { channel: u32, key: u8, velocity: f32, on: bool, press: optional(u64) },
    automation_meter: { channel: u32, generation: u64, instance: optional(str) },
    synth_meter: { channel: u32, generation: u64, instance: optional(u64) },
    channel_mix_live: { generation: u64, channel: u32, field: str, value: optional(f32) },
    channel_param_live: { generation: u64, channel: u32, param: str, value: optional(f32) },
    channel_select: { channel: optional(u32) },
    midi_set_enabled: { id: str, enabled: bool },
    channel_waveform: { channel: u32, points: u32 },
    record_set: { on: bool },
    metronome_set: { on: bool },
    project_open: { path: str },
    project_save_as: { path: str },
    project_export: { path: str, options: exportOptions },
  } satisfies ArgChecks;
  const ARGUMENT_CHECKS: Partial<Record<string, Record<string, RawCheck>>> = ARGS;

  /** Commands the test holds back (`holdCommand`), each until `releaseCommand`. */
  const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
  for (const [command, held] of Object.entries({ audio_log: seed.holdAudioLog, project_view: seed.holdProjectView })) {
    if (!held) continue;
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    holds.set(command, { promise, release });
  }
  const replyHolds = new Map<string, { promise: Promise<void>; release: () => void }>();
  const replyHoldCommands = new Set(["project_open", "pattern_list", "pattern_edit", "arrangement_view", "arrangement_mode", "arrangement_history", "arrangement_edit", "arrangement_seek"]);
  const refusals = new Map<string, string>();
  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args: clone(args ?? {}), at: performance.now() });
    // A held command waits here, before the engine sees it, until the test releases it.
    const held = holds.get(cmd);
    if (held) await held.promise;
    const refused = refusals.get(cmd);
    if (refused !== undefined) {
      refusals.delete(cmd);
      if (cmd === "pattern_edit") return clone({ status: "refused", reason: "engineBusy", message: refused,
        state: patternsView(), settlement: { recordingDisarmed: false, waiting: false } } satisfies PatternReply);
      throw refused;
    }
    if (!Object.hasOwn(commands, cmd)) throw `The mock engine has no command ${cmd}`;
    for (const [name, check] of Object.entries(ARGUMENT_CHECKS[cmd] ?? {})) {
      const why = check((args ?? {})[name]);
      if (why) throw `invalid args \`${name}\` for command \`${cmd}\`: ${why}`;
    }
    // Raw Playwright calls reach the typed handlers only after their argument checks run.
    const handler = commands[cmd as keyof typeof commands] as RawHandler;
    const result = await handler(args ?? {});
    const admitted = result instanceof ArrayBuffer ? result.slice(0) : clone(result);
    if (replyHoldCommands.has(cmd)) {
      workspaceTrace.push({ command: cmd, generation: typeof admitted === "object" && admitted && "generation" in admitted ? Number(admitted.generation) : s.generation,
        revision: typeof admitted === "object" && admitted && "revision" in admitted ? Number(admitted.revision) : arrangementRevision,
        status: typeof admitted === "object" && admitted && "status" in admitted ? String(admitted.status) : "read",
        effect: typeof admitted === "object" && admitted && "effect" in admitted ? clone(admitted.effect) : undefined });
      if (workspaceTrace.length > 200) workspaceTrace.shift();
      await replyHolds.get(cmd)?.promise;
    }
    // A raw `tauri::ipc::Response` arrives as an ArrayBuffer.
    return admitted;
  };

  const w = window as unknown as Record<string, unknown>;
  w.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback,
    unregisterCallback: (id: number) => callbacks.delete(id),
    runCallback: (id: number, data: unknown) => callbacks.get(id)?.(data),
    callbacks,
    convertFileSrc: (path: string) => path,
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { windowLabel: "main", label: "main" },
    },
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event: string, id: number) => callbacks.delete(id),
  };
  w.__grooviqMock = {
    heardFader: (track: number, field: string) => faderHolds.get(track + ":" + field) ?? faderValue(track, field),
    // The channel addition already owns its first hit in project history.
    initialHit(channel: number, pattern: number, step: number) {
      const current = s.project.pattern;
      if (current.id !== pattern || s.project.channels.at(-1)?.id !== channel) throw "Placement target changed";
      current.notes.push(noteBase(current, channel, stepTick(channel, step), DEFAULT_VELOCITY));
      notesChanged();
      return view();
    },
    heardMix: (id: number) => {
      const row = s.project.channels[channelIndex(id)];
      const { volume, pan, mute, solo } = row;
      return { volume, pan, mute, solo, ...heldMix.get(row) };
    },
    setAutomationCapture: (capture: CommandReply<"automation_meter">) => { automationCapture = capture; },
    setSynthMotion: (snapshot: SynthMotionSnapshot | null) => { synthMotion = snapshot; },
    trimState: trimView,
    trimInverseCount: () => trimUndo.length,
    refuseTrim: (message: string) => { trimRefusal=message; },
    holdTrimResponse: () => {
      if (trimResponseHold) throw new Error("Trim response already held");
      let release=()=>{};
      const promise=new Promise<void>(resolve=>{release=resolve;});
      trimResponseHold={promise,release};
    },
    releaseTrimResponse: () => { trimResponseHold?.release();trimResponseHold=null; },
    releaseExport: () => {
      if (!releaseExport) throw new Error("No export is held.");
      releaseExport();
    },
    calls,
    files,
    state: s,
    view,
    emit: emitRaw,
    emitEvent,
    ticks: ticksNow,
    /** Pins the playing transport at `ticks` (the live frames report it), or lets it run on. */
    hold: (ticks: number | null) => {
      s.transport.held = ticks;
    },
    /** A file as the mock holds it (a saved project's notes, ...), or null. */
    file: (path: string) => clone(files.get(path) ?? null),
    /** Next save writes its file/path, retains dirty state, then reports uncertainty. */
    unconfirmNextSave: () => { unconfirmNextSave = true; },
    /** Answers for the next open/save dialogs, in order (`null`: the person cancels). */
    queueDialog: (...answers: unknown[]) => s.dialogs.push(...answers),
    /** Window close and Cmd+Q ask the UI about unsaved changes or pending input. */
    requestClose: () => {
      if (dirty() || s.pendingInput) {
        emitEvent("close-requested", null);
        return true;
      }
      s.exitCount += 1;
      return false;
    },
    holdAudioRead: (path: string) => holdMedia(mediaReadHolds, path),
    releaseAudioRead: (path: string) => releaseMedia(mediaReadHolds, path),
    holdAudio: (path: string, phase: "worker" | "publication" = "worker") =>
      holdMedia(phase === "worker" ? mediaHolds : mediaPublicationHolds, path),
    releaseAudio: (path: string) => {
      releaseMedia(mediaHolds, path);
      releaseMedia(mediaPublicationHolds, path);
    },
    refuseAudio: (path: string) => releaseMedia(mediaHolds, path, false),
    holdSampler: (ticket: string) => holdMedia(samplerHolds, ticket),
    releaseSampler: (ticket: string) => releaseMedia(samplerHolds, ticket),
    holdWaveform: (request: number) => holdMedia(waveformHolds, request),
    releaseWaveform: (request: number) => releaseMedia(waveformHolds, request),
    /** Files dragged from the OS at CSS client coordinates. */
    drag: (paths: string[], drop: boolean, client = { x: 400, y: 300 }) => {
      // Wry 0.57.2 drag_drop.rs: WKWebView 74–124 and WebKitGTK 71–115 send logical units;
      // WebView2 225–309 sends physical pixels. Tauri wraps them unscaled. Retina hand-check: #636.
      const scale = seed.platform === "windows" ? window.devicePixelRatio : 1;
      const position = { x: client.x * scale, y: client.y * scale };
      emitRaw("tauri://drag-enter", { paths, position });
      emitRaw("tauri://drag-over", { position });
      if (drop) emitRaw("tauri://drag-drop", { paths, position });
      else emitRaw("tauri://drag-leave", null);
    },
    /** Delivers one frame now that says `playing` whatever the transport does: a frame the
     * engine rendered earlier and the stream delivers late. */
    injectLive: (playing: boolean, seekId?: string) => {
      const data = encodeLive();
      const v = new DataView(data);
      v.setUint8(1, (v.getUint8(1) & ~1) | (playing ? 1 : 0));
      if (seekId !== undefined) v.setBigUint64(40, BigInt(seekId), true);
      for (const socket of sockets) socket.onmessage?.(new MessageEvent("message", { data }));
      return sockets.size;
    },
    holdSeekApplication: () => { seekApplicationHeld = true; },
    applySeeks,
    /** The next call of `cmd` fails with `error`, as when the engine's queue is full. */
    refuseNext: (cmd: string, error: string) => {
      refusals.set(cmd, error);
    },
    /** Holds every later call of `cmd` before the engine handles it, until `releaseCommand`. */
    holdCommand: (cmd: string) => {
      let release = () => {};
      const promise = new Promise<void>((r) => (release = r));
      holds.set(cmd, { promise, release });
    },
    holdReply: (cmd: string) => {
      if (!replyHoldCommands.has(cmd) || replyHolds.has(cmd)) throw "Unsupported or already held workspace reply";
      let release = () => {}; const promise = new Promise<void>((resolve) => { release = resolve; });
      replyHolds.set(cmd, { promise, release });
    },
    releaseReply: (cmd: string) => { replyHolds.get(cmd)?.release(); replyHolds.delete(cmd); },
    refuseWorkspaceNext: (message: string) => { workspaceRefusal = message; },
    workspaceTrace: () => clone(workspaceTrace),
    workspaceSnapshot: () => ({ generation: s.generation, revision: arrangementRevision, nextId: s.project.nextId, selected: s.project.pattern.id,
      patterns: allPatterns().map((pattern) => ({ ...pattern, revision: patternBank.get(pattern.id)!.revision })),
      dirty: dirty(), playMode: s.project.playMode ?? "pattern",
      storedTrim: s.project.channels.filter((channel) => channel.kind !== "synth").map((channel) => ({ channel: channel.id,
        start: Object.hasOwn(channel.sampler, "start") ? new Uint32Array(new Float32Array([channel.sampler.start]).buffer)[0] : null,
        end: Object.hasOwn(channel.sampler, "end") ? new Uint32Array(new Float32Array([channel.sampler.end]).buffer)[0] : null })),
      trim: s.project.channels.filter((channel) => channel.kind !== "synth").map((channel) => [channel.id, trimView(channel.id)]) }),
    releaseCommand: (cmd: string) => {
      holds.get(cmd)?.release();
      holds.delete(cmd);
    },
    /** Holds back live frames (`true`) or lets them flow again. */
    pauseLive: (on: boolean) => {
      s.livePaused = on;
    },
    disconnectLive: () => {
      const connected = [...sockets];
      for (const socket of connected) {
        socket.close();
        socket.onclose?.(new CloseEvent("close"));
      }
      return connected.length;
    },
    /** A note that arrives from outside the UI's edits (the recorder, as `collect_recorded`
     * adds it): the engine bumps the notes revision and announces it. */
    addNote: (n: { channel: number; tick: number; length: number; key: number; velocity: number }) => {
      if (editPattern((pat) => {
        const note = { ...n, id: takeNoteId(pat), slide: false };
        pat.notes.push(note);
        growToNotes(pat, [note]);
      })) changed();
    },
    /** A plug or unplug includes the hub poll that observes it. */
    midiPlug: (port: string) => {
      const changed = !s.midi.present.includes(port);
      if (changed) s.midi.present = [...s.midi.present, port].sort();
      midiAttach(port);
      midiRetry();
      if (changed) emitEvent("midi-inputs-changed", null);
    },
    midiUnplug: (port: string) => {
      const changed = s.midi.present.includes(port);
      s.midi.present = s.midi.present.filter((id) => id !== port);
      midiRetire(port);
      midiRetry();
      if (changed) emitEvent("midi-inputs-changed", null);
    },
    midiMessage,
    midiNote: (port: string, key: number, velocity: number, on: boolean) =>
      midiMessage(port, [on ? 0x90 : 0x80, key, velocity]),
    midiStall: (stalled: boolean) => { s.midi.stalled = stalled; },
    midiRetry,
    midiOwed: () => [...s.midi.owed.values()].reduce((total, debt) =>
      total + [...debt.values()].reduce((count, presses) => count + presses.length, 0), 0),
    /** The names of the MIDI inputs switched off. */
    midiDisabled: () => [...s.midi.disabled],
    /** Recorded notes did not fit (the note cap): recording switches itself off, as the
     * shell's recorder thread does between two polls. */
    recordingStopsItself: (dropped: number) => stopsItself(dropped),
    /** The notes as the engine holds them. */
    notes: () => clone(s.project.pattern.notes),
    patterns: allPatterns,
    /** Live notes sounding now, as "channel:key". */
    live: () => [...s.live.keys()],
    autosave: () => {
      // autosave_notice.rs `succeeded`: the trouble is over.
      s.autosave.failure = null;
      s.autosavedAt = Math.floor(Date.now() / 1000);
      emitEvent("project-autosaved", s.autosavedAt);
    },
  };
}
