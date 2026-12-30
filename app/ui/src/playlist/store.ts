import { staleArrangement, changed } from "./refusal";
import { damagedAudio } from "../rack/audioFiles";
import { audioInspectorEdit, type InspectorResize, type SliderField } from "./audio/inspector";
import { applyClipPatch } from "./clipPatch";
import { IPC_LIMITS } from "../api/generated/contract";
import type { ArrangementOperation, ArrangementPage, ArrangementReply, ArrangementSeekReply, ArrangementStamp, ProjectHistoryReply } from "../api/arrangement";
import type { ProjectView } from "../api/project";
import type { PatternReply, PatternsView } from "../api/patterns";
import type { ProjectStamp } from "../project/context";
import type { AudioImportInput } from "./audio/media";
import { settleProjectEdits, TransitionWork } from "../project/pending";
import { nextMediaTicket } from "./audio/mediaTicket";

type MediaKind = "import" | "relink";
export type PlaylistSnapshot = ArrangementPage & Readonly<{ complete: true; playlistChangedAt?: number | null; sourcePeriods: Readonly<Record<number, number>> }>;
export type PlaylistState = Readonly<{
  snapshot: PlaylistSnapshot | null;
  busy: boolean;
  requiresRefresh: boolean;
  message: string | null;
  media: MediaKind | null;
  cancelRequested: boolean;
  cancelledMedia: MediaKind | null;
  waveformVersions: ReadonlyMap<number, number>;
}>;
export type PlaylistResult =
  | Readonly<{ status: "applied" | "refused"; reply: ArrangementReply }>
  | Readonly<{ status: "cancelled"; reply?: ArrangementReply }>
  | Readonly<{ status: "stale" | "blocked" | "unsettled" }>
  | Readonly<{ status: "unpublished"; native: "applied" | "unknown"; message: string }>;
export type PlaylistAdapter = Readonly<{
  origin: () => ProjectStamp;
  latestView: () => ProjectView | null;
  /** A Save waiting for an admitted ticket is current; New/Open/Restore are not. */
  current: (origin: ProjectStamp) => boolean;
  /** Admission only: includes the existing Save/gesture transition fence. */
  blocked: () => boolean;
  seekBlocked: () => boolean;
  beginTransition: () => () => void;
  enqueueRead: <T>(command: () => Promise<T>) => Promise<T>;
  enqueueMutation: <T>(command: () => Promise<T>) => Promise<T>;
  readPage: (offset: number, limit: number) => Promise<ArrangementPage>;
  readPatterns: () => Promise<PatternsView>;
  selectPattern: (base: PatternsView, pattern: number) => Promise<PatternReply>;
  edit: (stamp: ArrangementStamp, operations: readonly ArrangementOperation[]) => Promise<ArrangementReply>;
  importAudio: (stamp: ArrangementStamp, input: AudioImportInput, ticket: number) => Promise<ArrangementReply>;
  relinkAudio: (stamp: ArrangementStamp, asset: number, path: string, ticket: number) => Promise<ArrangementReply>;
  cancelAudio: (ticket: number) => Promise<boolean>;
  seek: (stamp: ArrangementStamp, tick: number) => Promise<ArrangementSeekReply>;
  readProject: () => Promise<ProjectView>;
  publishProject: (view: ProjectView, origin: ProjectStamp) => boolean;
  changed: (state: PlaylistState) => void;
}>;
type SliderChange = { field: SliderField; value: number };
// Exact published snapshots distinguish a same-revision reload without retaining old pages.
type SliderLine = { clip: number; stamps: WeakSet<ArrangementStamp> };
type SliderFlight = {
  current: () => boolean;
  changes: Map<SliderField, number>;
  follow?: { result: Promise<PlaylistResult>; resolve: (result: PlaylistResult) => void };
};

function sliderResize(snapshot: PlaylistSnapshot, id: number, changes: Map<SliderField, number>) {
  const clip = snapshot.clips.find(row => row.id === id);
  if (!clip || clip.content.type !== "audio") return null;
  let content = clip.content;
  for (const [field, value] of changes) {
    const next = audioInspectorEdit({ ...clip, content }, { field, value });
    if (next?.content.type === "audio") content = next.content;
  }
  if (content === clip.content) return undefined;
  return { kind: "resize", clip: id, startTick: clip.startTick, content } satisfies InspectorResize;
}

type MediaFlight = {
  readonly ticket: number;
  readonly kind: MediaKind;
  readonly origin: ProjectStamp;
  readonly result: Promise<PlaylistResult>;
  cancelRequested: boolean;
};

export const EMPTY_PLAYLIST: PlaylistState = { snapshot: null, busy: false, requiresRefresh: false, message: null,
  media: null, cancelRequested: false, cancelledMedia: null, waveformVersions: new Map() };
// Native sends cancellation as a refused acknowledgement with one of these reasons.
const mediaCancellationReasons = new Set([
  "Media ticket cancelled",
  "Older or cancelled media request",
  "Media preparation refused: Cancelled",
  "Media preparation failed: Cancelled",
  "Media request cancelled or superseded",
]);
const stampEquals = (a: ArrangementStamp, b: ArrangementStamp) => a.generation === b.generation && a.revision === b.revision;
const integer = (n: number, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= maximum;
const editChanged = "The Playlist changed just before your edit, so it wasn’t applied.";
const UNIQUE_UNCONFIRMED = "Grooviq couldn’t confirm Make unique.";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
function requireStamp(stamp: ArrangementStamp): void {
  if (!integer(stamp.generation) || !integer(stamp.revision)) throw new Error("Invalid native arrangement stamp");
}
function requireProject(current: () => boolean): void {
  if (!current()) throw new Error("The project changed while reading its arrangement");
}
function header(page: ArrangementPage): string {
  return JSON.stringify([page.tracks, page.audioAssets, page.loopRegion, page.playMode, page.songError, page.pendingRequests, page.warnings]);
}

/** A whole-list read with bounded progress. A drifted page never becomes a partial snapshot. */
export async function readArrangement(read: PlaylistAdapter["readPage"], current: () => boolean, limit = 256): Promise<Omit<PlaylistSnapshot, "sourcePeriods">> {
  if (!integer(limit, 256) || limit === 0) throw new Error("Invalid arrangement page limit");
  requireProject(current);
  const first = structuredClone(await read(0, limit));
  requireProject(current); requireStamp(first);
  if (first.offset !== 0 || !integer(first.total, 100_000) || first.tracks.length > 256 || first.audioAssets.length > 4096) throw new Error("Invalid native arrangement bounds");
  const trackIds = new Set(first.tracks.map(track => track.id));
  if (trackIds.size !== first.tracks.length || [...trackIds].some(id => !integer(id, 0xffffffff))) throw new Error("Invalid native track identities");
  const expectedHeader = header(first);
  const clips: ArrangementPage["clips"][number][] = [];
  const ids = new Set<number>();
  let page = first;
  for (;;) {
    if (!stampEquals(page, first) || page.total !== first.total || page.offset !== clips.length || header(page) !== expectedHeader || page.clips.length !== Math.min(limit, first.total - clips.length)) throw new Error("Arrangement changed between pages; refresh it");
    for (const clip of page.clips) {
      if (!integer(clip.id, 0xffffffff) || ids.has(clip.id) || !trackIds.has(clip.track)) throw new Error("Invalid native clip identity or track");
      ids.add(clip.id); clips.push(clip);
    }
    if (clips.length === first.total) break;
    requireProject(current);
    page = structuredClone(await read(clips.length, limit));
    requireProject(current);
  }
  return { ...first, clips, complete: true };
}

function periods(sources: PatternsView) {
  const sourcePeriods: Record<number, number> = {};
  for (const source of sources.patterns) {
    if (!integer(source.id, 0xffffffff) || !integer(source.revision, 0xffffffff) || !integer(source.steps, IPC_LIMITS.maxSteps) || source.steps === 0 || Object.hasOwn(sourcePeriods, source.id)) throw new Error("Invalid native pattern source metadata");
    sourcePeriods[source.id] = source.steps * 240;
  }
  return sourcePeriods;
}

// Only a certified marker refresh keeps both arrays. A full read or patch
// replaces them, so an input made against the old pages must not follow it.
function stampForPages(admitted: PlaylistSnapshot, current: PlaylistSnapshot | null): ArrangementStamp | null {
  if (!current || admitted.generation !== current.generation ||
      admitted.clips !== current.clips || admitted.tracks !== current.tracks) return null;
  // A resize can wrap its offset at the original pattern length.
  if (admitted.sourcePeriods !== current.sourcePeriods) {
    const ids = Object.keys(admitted.sourcePeriods);
    if (ids.length !== Object.keys(current.sourcePeriods).length ||
        ids.some(id => admitted.sourcePeriods[Number(id)] !== current.sourcePeriods[Number(id)])) return null;
  }
  return { generation: current.generation, revision: current.revision };
}

// Missing audio forces a full page read. A relink targets the asset itself,
// so a refreshed clip list is safe only while that same source is still missing.
function stampForMedia(admitted: PlaylistSnapshot, current: PlaylistSnapshot | null, asset?: number): ArrangementStamp | null {
  if (asset !== undefined && current && admitted.audioAssets.some(a => a.id === asset && a.missing) &&
      current.audioAssets.some(a => a.id === asset && a.missing)) {
    return { generation: current.generation, revision: current.revision };
  }
  return stampForPages(admitted, current);
}

/** Rejection travels through the real mutation lane so its flush also sees a refusal. */
class PlaylistOutcome extends Error {
  constructor(readonly result: PlaylistResult) { super("Playlist command did not publish"); }
}

/** Owns intent/publication only. The Session adapter supplies the existing command lane. */
export class PlaylistController {
  private readonly work = new TransitionWork();
  private value: PlaylistState = EMPTY_PLAYLIST;
  private publishedView: ProjectView | null = null;
  // Session adopts synchronously. Its React effect can arrive after input takes busy.
  private observedView: ProjectView | null = null;
  private stampedView: ProjectView | null = null;
  private epoch = 0;
  private waveformVersions: ReadonlyMap<number, number> = new Map();
  private slider: SliderFlight | null = null;
  private sliderLine: SliderLine | null = null;
  private mediaFlight: MediaFlight | null = null;
  constructor(private readonly adapter: PlaylistAdapter) {}
  get state(): PlaylistState { return this.value; }
  unsettled = (): boolean => this.work.unsettled() || this.mediaFlight !== null || this.value.requiresRefresh;
  settle = async (): Promise<boolean> => {
    const settled = await this.work.settle();
    return settled && !this.value.requiresRefresh;
  };
  private set(next: PlaylistState, observed = this.adapter.latestView()): void {
    if (next.requiresRefresh || !next.snapshot || !this.sliderLine?.stamps.has(next.snapshot)) this.sliderLine = null;
    if (next.snapshot !== this.value.snapshot) {
      this.observedView = next.snapshot ? observed : null;
    }
    if (next.snapshot !== this.value.snapshot || next.requiresRefresh) this.stampedView = null;
    this.value = next;
    this.adapter.changed(next);
  }

  // Only a patch carries a view taken under the same lock as its arrangement revision.
  // Recording can advance native history first. A stale Undo is refused rather than retargeted.
  historyStamp(view: ProjectView | null): ArrangementStamp | null {
    const { snapshot, busy, requiresRefresh } = this.value;
    if (!snapshot || busy || requiresRefresh || this.mediaFlight || !view || view !== this.stampedView) return null;
    return { generation: snapshot.generation, revision: snapshot.revision };
  }
  private current(origin: ProjectStamp, epoch: number): boolean { return this.epoch === epoch && this.adapter.current(origin); }
  retire = (): void => { this.epoch++; this.slider = null; this.publishedView = null; this.set(EMPTY_PLAYLIST); };

  retireMedia = (): void => {
    this.mediaFlight = null;
  };
  replaceMedia = (): void => {
    this.retireMedia();
    this.waveformVersions = new Map();
  };
  settleMedia = async (): Promise<boolean> => {
    await this.mediaFlight?.result;
    return !this.value.requiresRefresh;
  };
  invalidateWaveforms = (): void => {
    // Only relink can replace bytes while keeping the same asset and sample reference.
    this.waveformVersions = new Map([...this.waveformVersions].map(([asset, version]) => [asset, version + 1]));
  };

  importAudio = (expected: ArrangementStamp, input: AudioImportInput): Promise<PlaylistResult> =>
    this.mediaEdit(expected, "import", input.path, (stamp, ticket) => this.adapter.importAudio(stamp, input, ticket));

  relinkAudio = (expected: ArrangementStamp, asset: number, path: string): Promise<PlaylistResult> =>
    this.mediaEdit(expected, "relink", path, (stamp, ticket) => this.adapter.relinkAudio(stamp, asset, path, ticket), asset);

  cancelMedia = async (): Promise<void> => {
    const flight = this.mediaFlight;
    if (!flight || flight.cancelRequested || !this.adapter.current(flight.origin)) return;
    flight.cancelRequested = true;
    this.set({ ...this.value, cancelRequested: true });
    try {
      // False can mean an early tombstone or a published edit. Only the media reply settles it.
      await this.adapter.cancelAudio(flight.ticket);
    } catch {
      if (this.mediaFlight !== flight) return;
      flight.cancelRequested = false;
      this.set({ ...this.value, cancelRequested: false });
    }
  };

  private mediaEdit(
    expected: ArrangementStamp, kind: MediaKind, path: string, invoke: (stamp: ArrangementStamp, ticket: number) => Promise<ArrangementReply>,
    relinkedAsset?: number,
  ): Promise<PlaylistResult> {
    if (this.value.busy || this.mediaFlight || this.value.requiresRefresh || this.adapter.blocked() || this.adapter.seekBlocked()) {
      return Promise.resolve({ status: "blocked" });
    }
    if (!this.value.snapshot || !stampEquals(expected, this.value.snapshot)) return Promise.resolve({ status: "stale" });
    requireStamp(expected);
    const admitted = this.value.snapshot;
    const origin = { ...this.adapter.origin() };
    if (admitted.generation !== origin.generation || !this.adapter.current(origin)) return Promise.resolve({ status: "stale" });

    const current = () => this.mediaFlight === flight && this.adapter.current(origin);
    const run = async (): Promise<PlaylistResult> => {
      let invoked = false;
      let applied = false;
      try {
        const finish = this.adapter.beginTransition();
        let decoding: Promise<ArrangementReply>;
        let stamp: ArrangementStamp;
        try {
          const settled = await settleProjectEdits(this.settleMedia);
          // A preceding edit may have published while the transition suppressed React's refresh.
          // Only the check goes through the queue. Decoding must not hold it.
          if (settled && current() && !this.value.requiresRefresh && this.adapter.latestView() !== this.observedView) {
            await this.adapter.enqueueRead(() => current() && !this.value.requiresRefresh
              ? this.refresh("inLane") : Promise.resolve(false));
          }
          const isCurrent = current();
          const next = !this.value.requiresRefresh && this.adapter.latestView() === this.observedView
            ? stampForMedia(admitted, this.value.snapshot, relinkedAsset) : null;
          if (!settled || !isCurrent || !next) {
            if (flight.cancelRequested) {
              if (isCurrent) this.set({ ...this.value, cancelledMedia: kind });
              return { status: "cancelled" };
            }
            return { status: settled ? "stale" : "unsettled" };
          }
          stamp = next;
          invoked = true;
          decoding = invoke(stamp, flight.ticket);
        } finally {
          finish();
        }
        // Allow replacement while decoding. Only the final readback enters the Session lane.
        const reply = await decoding;
        return await this.adapter.enqueueRead(async () => {
          if (!current()) return { status: "stale" };
          requireStamp(reply);
          if (reply.generation !== stamp.generation || reply.revision < stamp.revision) throw new Error("Invalid native audio acknowledgement");
          if (reply.status === "refused") {
            const cancelled = flight.cancelRequested && mediaCancellationReasons.has(reply.message ?? "");
            if (!cancelled && reply.message === staleArrangement) {
              if (kind === "import") await this.recover("The Playlist changed while the sound was loading, so it wasn’t added.", "Drop it again.");
              else await this.recover("The Playlist changed while the sound was loading.", "Choose the file again.");
              return { status: "refused", reply };
            }
            const requiresRefresh = reply.reload && reply.revision !== stamp.revision;
            const cancelledMessage = requiresRefresh ? "The project changed while loading audio. Refresh the Playlist." : null;
            this.set({ ...this.value, requiresRefresh,
              cancelledMedia: cancelled ? kind : null,
              message: cancelled ? cancelledMessage : damagedAudio(reply.message ?? "", path) ?? reply.message ?? (kind === "import" ? "The audio import was refused" : "The audio file couldn’t be loaded") });
            return { status: cancelled ? "cancelled" : "refused", reply };
          }
          if (reply.status !== "applied" || !reply.changed || reply.revision <= stamp.revision) throw new Error("Invalid native audio outcome");
          applied = true;
          const { snapshot } = await this.observe(current);
          if (snapshot.generation !== stamp.generation || snapshot.revision < reply.revision) throw new Error("The audio edit is not yet observable");
          const view = await this.adapter.readProject();
          if (!current()) return { status: "stale" };
          if (view.generation !== origin.generation || !this.adapter.publishProject(view, origin)) throw new Error("The audio edit could not be published");
          if (relinkedAsset !== undefined) {
            const version = (this.waveformVersions.get(relinkedAsset) ?? 0) + 1;
            this.waveformVersions = new Map(this.waveformVersions).set(relinkedAsset, version);
          }
          this.set({ ...this.value, snapshot, requiresRefresh: false, message: null, waveformVersions: this.waveformVersions });
          this.publishedView = view;
          return { status: "applied", reply };
        });
      } catch (error) {
        if (!current()) return { status: "stale" };
        const message = messageOf(error);
        this.set({ ...this.value, requiresRefresh: invoked, message });
        return invoked ? { status: "unpublished", native: applied ? "applied" : "unknown", message } : { status: "unsettled" };
      } finally {
        if (this.mediaFlight === flight) {
          this.retireMedia();
          this.set({ ...this.value, media: null, cancelRequested: false });
        }
      }
    };

    const flight: MediaFlight = { kind, origin, ticket: nextMediaTicket(),
      result: Promise.resolve().then(run), cancelRequested: false };
    this.mediaFlight = flight;
    this.set({ ...this.value, media: kind, cancelRequested: false, cancelledMedia: null, message: null });
    return flight.result;
  }

  private async observe(current: () => boolean, bank?: PatternsView): Promise<{ snapshot: PlaylistSnapshot; patterns: PatternsView }> {
    const snapshot = await readArrangement(this.adapter.readPage, current);
    // A rename can invalidate the pages while the marker read still describes their sources.
    const sources = bank?.generation === snapshot.generation && bank.arrangementRevision === snapshot.revision
      ? bank : await this.adapter.readPatterns();
    requireProject(current);
    if (sources.generation !== snapshot.generation || sources.arrangementRevision !== snapshot.revision || !Array.isArray(sources.patterns)) throw new Error("Pattern sources changed while reading the playlist; refresh it");
    const sourcePeriods = periods(sources);
    if (snapshot.clips.some(clip => clip.content.type === "pattern" && !Object.hasOwn(sourcePeriods, clip.content.pattern))) throw new Error("A playlist pattern source is unavailable; refresh it");
    return { snapshot: { ...snapshot, sourcePeriods, playlistChangedAt: sources.playlistChangedAt }, patterns: sources };
  }

  private reusable() {
    const { busy, requiresRefresh, message } = this.value;
    return busy || requiresRefresh || message || this.mediaFlight ? null : this.reusablePages();
  }

  private reusablePages() {
    const { snapshot } = this.value;
    if (!snapshot?.complete ||
        snapshot.clips.length !== snapshot.total || snapshot.songError !== null ||
        snapshot.pendingRequests.length || snapshot.warnings.length ||
        snapshot.playlistChangedAt == null || !integer(snapshot.playlistChangedAt) ||
        snapshot.playlistChangedAt > snapshot.revision) return null;
    return snapshot;
  }

  // The write guard advances even for a fader. Only native can certify the intervening edits.
  private async probePages(base: PlaylistSnapshot) {
    try {
      const bank = await this.adapter.readPatterns();
      const { playlistChangedAt, arrangementRevision: revision } = bank;
      if (bank.generation !== base.generation || bank.view.generation !== base.generation || bank.view.pattern.id !== bank.selected ||
          !integer(revision) || revision < base.revision || !Array.isArray(bank.patterns)) return null;
      if (playlistChangedAt != null && (!integer(playlistChangedAt) || playlistChangedAt > revision ||
          base.playlistChangedAt == null || playlistChangedAt < base.playlistChangedAt)) return null;
      if (playlistChangedAt == null || playlistChangedAt > base.revision) return { bank, reused: null };
      const sourcePeriods = periods(bank);
      // The full read validated all clip sources. Check the pattern identities, not every clip.
      const ids = Object.keys(base.sourcePeriods);
      if (ids.length !== bank.patterns.length || ids.some(id => !Object.hasOwn(sourcePeriods, id))) return null;
      return { bank, reused: { snapshot: { ...base, revision, playlistChangedAt, sourcePeriods }, view: bank.view } };
    } catch {
      return null;
    }
  }

  private async selectUniqueSource(clipId: number, reply: ArrangementReply, current: () => boolean) {
    const { snapshot, patterns } = await this.observe(current);
    const [pattern] = reply.createdIds;
    const target = snapshot.clips.find(clip => clip.id === clipId);
    if (!reply.changed || reply.createdIds.length !== 1 || !integer(pattern, 0xffffffff) ||
        snapshot.generation !== reply.generation || snapshot.revision !== reply.revision ||
        target?.content.type !== "pattern" || target.content.pattern !== pattern ||
        Object.hasOwn(this.value.snapshot?.sourcePeriods ?? {}, pattern)) {
      throw new Error(UNIQUE_UNCONFIRMED);
    }
    const selection = await this.adapter.selectPattern(patterns, pattern);
    requireProject(current);
    if (selection.status === "refused") throw new Error(selection.message);
    const selected = selection.state;
    if (selected.generation !== reply.generation || selected.selected !== pattern ||
        selected.view.generation !== reply.generation || selected.view.pattern.id !== pattern ||
        selected.arrangementRevision < snapshot.revision) {
      throw new Error(UNIQUE_UNCONFIRMED);
    }
    return { pattern, revision: selected.arrangementRevision };
  }

  // React can deliver our own adoption after busy clears. Only that exact object
  // corresponds to the complete snapshot we just read, and only on the next change.
  projectViewChanged = async (view: ProjectView | null): Promise<void> => {
    const published = this.publishedView;
    this.publishedView = null;
    if (view === null || (view === published && !this.value.requiresRefresh && this.value.snapshot)) return;
    const base = this.reusable();
    await this.refresh(base !== null && base.generation === view.generation ? "check" : "full");
  };

  reload = () => this.refresh("full");

  // Called inside the current queue entry. Keep the refusal visible after a successful read.
  private async recover(message: string, retry: string) {
    const { busy } = this.value;
    this.set({ ...this.value, busy: true, requiresRefresh: true, message });
    const origin = this.adapter.origin(), epoch = this.epoch;
    const ok = await this.refresh("recover");
    if (this.current(origin, epoch)) {
      this.set({ ...this.value, busy, message: message + " " + (ok ? retry : this.value.message) });
    }
  }

  private async refresh(mode: "full" | "check" | "inLane" | "afterRefusal" | "recover"): Promise<boolean> {
    this.publishedView = null;
    const checkMarker = mode === "check" || mode === "inLane";
    if ((mode === "full" || mode === "check") && (this.value.busy || this.adapter.blocked())) return false;
    const origin = { ...this.adapter.origin() }, epoch = this.epoch;
    const recoverPublication = this.value.requiresRefresh || mode === "afterRefusal";
    let ownsBusy = mode === "full";
    if (ownsBusy) this.set({ ...this.value, busy: true });
    try {
      const read = async () => {
        const current = () => this.current(origin, epoch);
        let observed = this.adapter.latestView();
        let bank: PatternsView | undefined;
        if (checkMarker) {
          if (!current() || this.value.requiresRefresh) return false;
          // Input admitted since enqueue owns busy or media and awaits this check.
          const cached = this.reusablePages();
          if (cached?.generation === origin.generation) {
            const result = await this.probePages(cached);
            if (!current() || this.value.snapshot !== cached || this.value.requiresRefresh) return false;
            if (result?.reused) {
              this.set({ ...this.value, snapshot: result.reused.snapshot }, observed);
              return true;
            }
            bank = result?.bank;
          }
          ownsBusy = !this.value.busy;
          if (ownsBusy) this.set({ ...this.value, busy: true });
        }
        const { snapshot } = await this.observe(current, bank);
        if (snapshot.generation !== origin.generation) throw new Error("The project changed before the playlist loaded");
        if (recoverPublication) {
          const view = await this.adapter.readProject();
          requireProject(current);
          if (view.generation !== origin.generation || !this.adapter.publishProject(view, origin)) throw new Error("The playlist view could not be published");
          observed = view;
          if (mode === "recover") this.publishedView = view;
        }
        this.set({ ...this.value, snapshot, busy: true, requiresRefresh: false, message: null, cancelledMedia: null,
          media: this.mediaFlight?.kind ?? null, cancelRequested: this.mediaFlight?.cancelRequested ?? false, waveformVersions: this.waveformVersions }, observed);
        return true;
      };
      // The caller already owns the Session queue. Enqueuing behind it would wait on itself.
      return await (mode === "inLane" || mode === "recover" ? read() : this.adapter.enqueueRead(read));
    } catch (error) {
      // A failed observation invalidates editing, but does not invent unsaved native work.
      // An existing unpublished-edit obligation remains latched in requiresRefresh.
      if (this.current(origin, epoch)) this.set({ ...this.value, snapshot: null, message: messageOf(error) });
      return false;
    } finally {
      if (ownsBusy && this.current(origin, epoch)) this.set({ ...this.value, busy: false });
    }
  }

  seek = async (expected: ArrangementStamp, tick: number): Promise<bigint | undefined> => {
    const blocked = () => this.adapter.blocked() || this.adapter.seekBlocked();
    if (this.value.busy || this.mediaFlight || this.value.requiresRefresh || blocked()) return;
    if (!this.value.snapshot || !stampEquals(expected, this.value.snapshot)) return;
    requireStamp(expected);
    if (!integer(tick, 38_400_000)) return;
    const admitted = this.value.snapshot, origin = { ...this.adapter.origin() }, epoch = this.epoch;
    let sent: ArrangementStamp | null = null;
    const current = () => this.current(origin, epoch) && admitted.generation === origin.generation &&
      !!this.value.snapshot && !this.value.requiresRefresh && (!sent || stampEquals(sent, this.value.snapshot));
    if (!current()) return;
    try {
      return await this.adapter.enqueueRead(async () => {
        if (!current() || blocked()) return;
        if (this.adapter.latestView() !== this.observedView) {
          await this.refresh("inLane");
          if (!current() || blocked() || this.adapter.latestView() !== this.observedView) return;
        }
        sent = stampForPages(admitted, this.value.snapshot);
        if (!sent) return;
        const reply = await this.adapter.seek(sent, tick);
        if (!current()) return;
        if (reply.status === "refused") {
          if (reply.message === staleArrangement) await this.recover(changed, "Try again.");
          else this.set({ ...this.value, message: reply.message ?? "Seek refused" });
          return;
        }
        requireStamp(reply);
        if (reply.status !== "admitted" || !stampEquals(reply, sent) ||
          typeof reply.seekId !== "string" || !/^[1-9][0-9]{0,19}$/.test(reply.seekId)) {
          throw new Error("Invalid native seek acknowledgement");
        }
        const id = BigInt(reply.seekId);
        if (id > 0xffff_ffff_ffff_ffffn) throw new Error("Invalid native seek acknowledgement");
        this.set({ ...this.value, message: null });
        return id;
      });
    } catch (error) {
      if (current()) this.set({ ...this.value, message: messageOf(error) });
    }
  };

  // History already owns the session mutation queue. Never enqueue another read here.
  publishHistory = async (origin: ProjectStamp, request: ArrangementStamp,
    reply: Extract<ProjectHistoryReply, { status: "applied" }>, still: () => boolean): Promise<boolean> => {
    const epoch = this.epoch;
    const current = () => this.current(origin, epoch) && still();
    if (!current()) return false;
    let wasBusy: boolean | undefined;
    try {
      const patch = this.value.requiresRefresh ? null : applyClipPatch(this.value.snapshot, request, reply);
      const base = !patch && !reply.patch && reply.effect.kind === "arrangement" ? this.reusable() : null;
      const probe = base && await this.probePages(base);
      const candidate = probe?.reused;
      if (!current()) return false;
      wasBusy = this.value.busy;
      const reused = candidate && !this.value.requiresRefresh && this.reusablePages() === base &&
        candidate.snapshot.revision >= reply.revision ? candidate : null;
      if (!patch && !reused) {
        this.invalidateWaveforms();
        this.set({ ...this.value, busy: true });
      }
      const { snapshot } = patch ?? reused ?? await this.observe(current, probe?.bank);
      if (snapshot.generation !== origin.generation ||
          snapshot.revision < Math.max(request.revision, reply.revision, this.value.snapshot?.revision ?? 0)) {
        throw new Error("History is not yet observable");
      }
      const view = patch?.view ?? reused?.view ?? await this.adapter.readProject();
      requireProject(current);
      if (view.generation !== origin.generation || !this.adapter.publishProject(view, origin)) {
        throw new Error("History could not be published");
      }
      this.set({ ...this.value, snapshot, busy: wasBusy, requiresRefresh: false, message: null, waveformVersions: this.waveformVersions });
      this.publishedView = view;
      if (patch) this.stampedView = view;
      return true;
    } catch (error) {
      if (!this.current(origin, epoch)) return false;
      this.set({ ...this.value, busy: wasBusy ?? this.value.busy, requiresRefresh: true, message: messageOf(error) });
      throw error;
    }
  };

  canFollowAudio = (stamp: ArrangementStamp, clip: number): boolean => {
    const active = this.slider;
    const { snapshot, busy, media } = this.value;
    const line = this.sliderLine;
    if (!snapshot || !line || line.clip !== clip || media) return false;
    // Once idle, only a gesture holding an earlier snapshot can still need the line.
    if (!active) return !busy && !this.adapter.blocked() && stamp !== snapshot && line.stamps.has(stamp);
    return active.current() && (stampEquals(stamp, snapshot) || line.stamps.has(stamp));
  };

  adjustAudio = (expected: ArrangementStamp, clip: number, edit: SliderChange): Promise<PlaylistResult> => {
    const active = this.slider;
    const follows = this.canFollowAudio(expected, clip);
    if (active && follows) {
      active.changes.set(edit.field, edit.value);
      if (!active.follow) {
        let resolve!: (result: PlaylistResult) => void;
        const result = new Promise<PlaylistResult>(done => { resolve = done; });
        active.follow = { result, resolve };
      }
      return active.follow.result;
    }
    const snapshot = this.value.snapshot;
    if (!snapshot || (!follows && !stampEquals(expected, snapshot))) return Promise.resolve({ status: "stale" });
    const op = sliderResize(snapshot, clip, new Map([[edit.field, edit.value]]));
    if (!op) return Promise.resolve({ status: op === null ? "stale" : "blocked" });
    return this.startMutation(snapshot, [op], undefined, { clip, field: edit.field });
  };

  mutate = (expected: ArrangementStamp, operations: readonly ArrangementOperation[], still?: () => boolean) =>
    this.startMutation(expected, operations, still);

  private startMutation(expected: ArrangementStamp, operations: readonly ArrangementOperation[], still?: () => boolean,
    firstSlider?: { clip: number; field: SliderField }): Promise<PlaylistResult> {
    if (this.value.busy || this.mediaFlight || this.value.requiresRefresh || this.adapter.blocked()) return Promise.resolve({ status: "blocked" });
    if (!this.value.snapshot || !stampEquals(expected, this.value.snapshot)) return Promise.resolve({ status: "stale" });
    requireStamp(expected);
    if (operations.length === 0) return Promise.resolve({ status: "blocked" });
    const admitted = this.value.snapshot, origin = { ...this.adapter.origin() }, epoch = this.epoch;
    if (admitted.generation !== origin.generation || !this.current(origin, epoch)) return Promise.resolve({ status: "stale" });
    const batch = structuredClone(operations);
    const unique = batch.length === 1 && batch[0].kind === "makeUnique" ? batch[0] : null;
    const patternUnique = unique !== null &&
      this.value.snapshot.clips.some(clip => clip.id === unique.clip && clip.content.type === "pattern") ? unique : null;
    const send = async (admitted: PlaylistSnapshot, batch: readonly ArrangementOperation[]): Promise<PlaylistResult> => {
      let invoked = false;
      let applied = false;
      try {
        return await this.adapter.enqueueMutation<PlaylistResult>(async () => {
          const current = () => this.current(origin, epoch);
          if (!current()) throw new PlaylistOutcome({ status: "stale" });
          if (this.value.requiresRefresh || !this.value.snapshot) return { status: "blocked" };
          if (this.adapter.latestView() !== this.observedView) {
            await this.refresh("inLane");
            if (!current() || this.adapter.latestView() !== this.observedView) return { status: "blocked" };
          }
          const captured = stampForPages(admitted, this.value.snapshot);
          if (!captured) return { status: "blocked" };
          if (still && !still()) {
            // An automatic reload can miss a Session publication while preflight is busy.
            try {
              const { snapshot } = await this.observe(current);
              if (!current()) return { status: "cancelled" };
              if (snapshot.generation !== captured.generation || snapshot.revision < captured.revision) throw new Error("The playlist changed before it could be refreshed");
              this.set({ ...this.value, snapshot });
            } catch (error) {
              if (current()) this.set({ ...this.value, snapshot: null, message: messageOf(error) });
            }
            return { status: "cancelled" };
          }
          invoked = true;
          const reply = await this.adapter.edit(captured, batch);
          if (!this.current(origin, epoch)) throw new PlaylistOutcome({ status: "stale" });
          requireStamp(reply);
          if (reply.generation !== captured.generation || reply.revision < captured.revision) throw new Error("Invalid native playlist acknowledgement");
          if (reply.status === "refused") {
            if (reply.message === staleArrangement) await this.recover(editChanged, "Try again.");
            else this.set({ ...this.value, snapshot: slider ? { ...this.value.snapshot } : this.value.snapshot,
              requiresRefresh: reply.reload, message: reply.message ?? "The playlist edit was refused" }, this.observedView);
            throw new PlaylistOutcome({ status: "refused", reply });
          }
          if (reply.status !== "applied" || (reply.changed && reply.revision === captured.revision)) throw new Error("Invalid native playlist outcome");
          applied = true;
          try {
            // Save waits for this ticket, including the source switch after an accepted clone.
            const selection = patternUnique ? await this.selectUniqueSource(patternUnique.clip, reply, current) : null;
            const patch = applyClipPatch(this.value.snapshot, captured, reply, batch);
            const { snapshot } = patch ?? await this.observe(current);
            if (snapshot.generation !== captured.generation || snapshot.revision < reply.revision) throw new Error("Playlist acknowledgement is not yet observable");
            const view = patch ? patch.view : await this.adapter.readProject();
            if (!current()) throw new PlaylistOutcome({ status: "stale" });
            if (selection && (snapshot.revision !== selection.revision || view.pattern.id !== selection.pattern)) {
              throw new Error(UNIQUE_UNCONFIRMED);
            }
            if (view.generation !== origin.generation || !this.adapter.publishProject(view, origin)) throw new Error("The accepted playlist edit could not be published");
            // Link only this acknowledgement, never a later revision seen during readback.
            if (line && snapshot.revision === reply.revision && !reply.reload) line.stamps.add(snapshot);
            this.set({ ...this.value, snapshot, busy: true, requiresRefresh: false, message: null, waveformVersions: this.waveformVersions });
            this.publishedView = view;
            if (patch) this.stampedView = view;
            return { status: "applied", reply };
          } catch (error) {
            if (!patternUnique || !current()) throw error;
            // The clone already committed. Let its explicit readback resolve the obligation
            // instead of recording a second, unrelated refusal in the shared command queue.
            const message = messageOf(error);
            if (message === UNIQUE_UNCONFIRMED) await this.recover(message, "Check which pattern the clip uses now.");
            else this.set({ ...this.value, requiresRefresh: true, message });
            return { status: "unpublished", native: "applied", message };
          }
        });
      } catch (error) {
        if (error instanceof PlaylistOutcome) return error.result;
        if (!this.current(origin, epoch)) return { status: "stale" };
        const message = messageOf(error);
        this.set({ ...this.value, requiresRefresh: invoked, message });
        return invoked ? { status: "unpublished", native: applied ? "applied" : "unknown", message } : { status: "unsettled" };
      }
    };
    const line = !firstSlider ? null : this.sliderLine?.clip === firstSlider.clip ? this.sliderLine
      : { clip: firstSlider.clip, stamps: new WeakSet<ArrangementStamp>([admitted]) };
    const slider: SliderFlight | null = line && { current: () => this.current(origin, epoch), changes: new Map() };
    let failed = false;
    return this.work.run(async (): Promise<PlaylistResult> => {
      this.slider = slider;
      this.sliderLine = line;
      this.set({ ...this.value, busy: true, message: null, cancelledMedia: null });
      let finish: (() => void) | null = null;
      let refusal: string | null = null;
      try {
        finish = this.adapter.beginTransition();
        if (!await settleProjectEdits(this.settle)) return { status: "unsettled" };
        const first = await send(admitted, batch);
        let previous = first;
        if (!firstSlider || !slider) return first;
        let fields = [firstSlider.field];
        while (slider.follow && slider.current()) {
          if (previous.status === "refused") {
            refusal = this.value.message;
            if (previous.reply.message === staleArrangement) {
              if (this.value.requiresRefresh) break;
            } else if (!await this.refresh("afterRefusal") || !slider.current()) break;
          } else if (previous.status !== "applied" || this.sliderLine !== line) break;
          const base = this.value.snapshot;
          if (!base) break;
          // Detach this batch before awaiting native. Later releases get a separate result.
          const { changes, follow } = slider;
          const next = sliderResize(base, firstSlider.clip, changes);
          slider.follow = undefined;
          slider.changes = new Map();
          const result: PlaylistResult = next ? await send(base, [next]) : { status: next === null ? "stale" : "blocked" };
          if (previous.status === "refused" && previous.reply.message === staleArrangement &&
              result.status === "applied" && fields.every(field => changes.has(field))) refusal = null;
          follow.resolve(result);
          if (result.status !== "applied" && result.status !== "blocked") failed = true;
          previous = result;
          fields = [...changes.keys()];
        }
        return first;
      } catch (error) {
        if (!this.current(origin, epoch)) return { status: "stale" };
        this.set({ ...this.value, message: messageOf(error) });
        return { status: "unsettled" };
      } finally {
        if (this.slider === slider) this.slider = null;
        slider?.follow?.resolve({ status: "stale" });
        finish?.();
        if (this.current(origin, epoch)) {
          const message = this.value.message;
          if (slider?.follow) {
            failed = true;
            if (!message) refusal ??= editChanged + " Try again.";
          }
          this.set({ ...this.value, busy: false, message: refusal && message && refusal !== message
            ? refusal + " " + message : refusal ?? message });
        }
      }
    }, result => {
      if (failed) return false;
      return result.status === "applied" || result.status === "cancelled" || result.status === "blocked" ||
        (patternUnique !== null && result.status === "unpublished" && result.native === "applied");
    });
  }
}
