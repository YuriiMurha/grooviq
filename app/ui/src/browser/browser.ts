import { folderAction, missingFolder, problem, starterRoot } from "./folderHelp";
import { finishAdjustments } from "../project/pending";
import { isSoundUndo, pendingSound, soundIsNext, type PendingSound } from "./placementUndo";
import { soundSlot, type NoticeSound, type SoundResult } from "./notices";
import { Details } from "./details";
import { completionNotice, folderNotice, placementProblem, sameProject, unreadableNotice, type RecoveredPlacement } from "./placementFlow";
import { copyDestination, type Placement, type Swap } from "./placement";

export const categories = ["All", "Drums", "Bass", "Loops", "Voices", "Effects"] as const;
export type Category = typeof categories[number];

export interface Folder {
  id: number;
  name: string;
  revision: number;
  sounds: number;
  status: "ready" | "queued" | "scanning" | "missing" | "stalled" | "cancelled" | "unreadable" | "failed";
  scanned?: number;
  warning?: string;
  limits?: readonly string[];
}

export interface SoundRef {
  root: number;
  revision: number;
  id: string;
}

export interface Sound extends SoundRef {
  name: string;
  folder: string;
}

export interface Summary {
  seconds: number;
  peaks: readonly number[];
}

export type Detail = Summary | "online" | "unreadable";
export interface Page { hits: Sound[]; next: number | null }
export interface Query { root: number; revision: number; text: string; category: Category; start: number }

// The adapter supplies a cached folder snapshot and updates it at a bounded
// rate. Every file operation takes an ID and revision, never a display path.
export interface BrowserHost {
  setOpen?: (open: boolean) => void;
  watch: (update: (folders: readonly Folder[], notice?: string, help?: "choose" | SoundRef) => void) => () => void;
  choose: () => Promise<void>;
  refresh: (id: number) => Promise<void>;
  cancel: (id: number) => Promise<void>;
  remove: (id: number) => Promise<void>;
  search: (request: Query) => Promise<Page>;
  // Check membership without opening audio. Only a definitive absence means gone.
  contains: (sound: SoundRef) => Promise<boolean>;
  describe: (sound: SoundRef) => Promise<Detail>;
  // Resolve on natural completion or stop. A newer ticket supersedes any pending decode.
  preview: (sound: SoundRef, ticket: number) => Promise<void>;
  stop: (ticket: number) => void;
  waiting: (sound: Sound | null) => void;
  current: () => Placement["project"] | null;
  report: (result: SoundResult) => void;
  // Release only this hint. The host may have displayed another action since.
  progress?: (message: string) => () => void;
  active?: () => boolean;
  cancelPlacement?: (teardown?: boolean) => boolean;
  cancelUnsent?: () => boolean;
  undoHead?: () => Promise<string | null>;
  place: (sound: SoundRef, target: Omit<Placement, "sound">) => Promise<void | RecoveredPlacement>;
}

type OpenPanel = { added?: number };

type PendingPlacement = {
  panel?: OpenPanel;
  request: Placement;
  source: NoticeSound;
  undo?: PendingSound;
  reading?: Promise<void>;
  started: number;
  pick?: number;
  done: () => void;
  finished: Promise<void>;
};
const maxWaiting = 8;
export const pageSize = 128;
const cloudNotice = "Only in the cloud. Download it first.";

export function visibleRange(count: number, top: number, height: number, pitch: number) {
  const first = Math.max(0, Math.floor(top / pitch) - 1);
  const end = Math.min(count, Math.ceil((top + height) / pitch) + 1);
  return { first, end };
}

const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function soundName(name: string) {
  return name.replace(/\.(?:wav|aiff?|flac|mp3|ogg)$/i, "") || name;
}

// Let CSS shorten only the prefix. Keep take numbers, keys and combined
// characters intact without measuring text on every resize.
export function nameParts(stem: string) {
  // Keep directional runs together so the browser can resolve their order.
  if (/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1eeff}]/u.test(stem)) {
    return [stem, ""] as const;
  }
  const offsets = Array.from(characters.segment(stem), part => part.index);
  // Put spaces into the shrinking prefix. At full width words still separate.
  const end = offsets.length > 8 ? offsets.slice(-8).find(i => !/\s/.test(stem[i])) ?? 0 : 0;
  return [stem.slice(0, end), stem.slice(end)] as const;
}

export function limitQuery(text: string) {
  const target = new Uint8Array(256);
  const { read } = new TextEncoder().encodeInto(text, target);
  return text.slice(0, read);
}

export function peakHeight(peaks: readonly number[], start: number, end: number) {
  let peak = 0;
  for (let j = start; j < end; j++) {
    if (Number.isFinite(peaks[j])) peak = Math.max(peak, Math.abs(peaks[j]));
  }
  return Math.max(0.55, Math.min(1, peak) * 11);
}

function reference({ root, revision, id }: SoundRef): SoundRef { return { root, revision, id }; }

export function time(seconds: number) {
  if (seconds < 1) return Math.round(seconds * 1000) + " ms";
  if (seconds < 60) return seconds.toFixed(2) + " s";
  const whole = Math.round(seconds);
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

export function busy(folder: Folder) {
  return ["scanning", "queued", "stalled"].includes(folder.status);
}

// Plain state shared by pointer and keyboard input. Unfiltered pages can
// jump directly to an offset. Filtered pages follow the native scan cursors.
export class BrowserModel {
  folders: readonly Folder[] = [];
  folder?: Folder;
  text = "";
  category: Category = "All";
  count = 0;
  active = -1;
  selected?: Sound;
  // The host can keep playing decoded bytes after the file leaves the list.
  private voice?: Sound;
  get playing() { return !!this.voice; }
  get card() { return this.selected ?? this.voice; }
  private placements: PendingPlacement[] = [];
  private panel?: OpenPanel;
  openPanel(): OpenPanel {
    this.panel = {};
    return this.panel;
  }
  closePanel() { this.panel = undefined; }
  private swaps: { channel: number; from: string; to: string }[] = [];

  // Only receipts from this queue can advance a captured plate. A relink or
  // Undo gives the sampler a new revision with no link from the old one.
  acceptedSwap(target: Pick<Swap, "channel" | "sampleRevision">, revision: string) {
    this.swaps.push({ channel: target.channel, from: target.sampleRevision, to: revision });
    if (this.swaps.length > maxWaiting + 1) this.swaps.shift();
  }

  resolveSwap = (swap: Swap): Swap => {
    let revision = swap.sampleRevision;
    for (const link of this.swaps) {
      if (link.channel === swap.channel && link.from === revision) revision = link.to;
    }
    return { ...swap, sampleRevision: revision };
  };

  readonly pendingUndo = soundSlot<PendingSound>();
  private receipt?: { id: string; token: string };
  get placingSound() { return this.placements[0]?.source; }
  private finishProgress?: () => void;
  notice = "";
  private noticeHelp?: "choose" | SoundRef;
  private message?: { text: string; missing?: SoundRef };
  private failedPage?: number;
  private repeatTimer?: ReturnType<typeof setTimeout>;
  private checking?: Sound;
  private online?: Sound;
  readonly details: Details;

  get error() {
    const target = this.message?.missing;
    if (target && !this.folders.some(f => f.id === target.root && f.revision === target.revision)) return "";
    return this.message?.text || (this.failedPage !== undefined ? "Can’t load these sounds. Refresh the folder." : "");
  }

  private get help() {
    return this.error ? this.message?.missing : this.noticeHelp;
  }

  get helpFolder() {
    const target = this.help;
    if (!target || target === "choose") return;
    return this.folders.find(f => f.id === target.root && f.revision === target.revision);
  }

  get alert() {
    if (this.help === "choose") return { text: this.notice, action: "choose" as const };
    if (this.help) {
      const folder = this.helpFolder;
      if (!folder || busy(folder) || (folder.id === this.folder?.id && folder.status === "missing")) return;
      return { text: missingFolder, action: "refresh" as const, folder };
    }
    return { text: this.error || this.notice };
  }

  get showEmpty() {
    const folder = this.folder;
    return folder?.status === "ready" && !this.count && !this.loading && !this.error && !this.alert?.action &&
      (!problem(folder) || (this.filtered && folder.sounds > 0));
  }

  get showFolderControl() {
    const folder = this.folder;
    if (!folder || folder.id === starterRoot) return false;
    const help = folderAction(folder);
    const alert = this.alert;
    return help !== "refresh" && help !== "cancel" &&
      !(alert?.action === "refresh" && alert.folder?.id === folder.id);
  }

  get selectedFolder() { return this.folders.find(f => f.id === this.selected?.root); }
  get unavailable() {
    return !this.selected || this.selectedFolder?.status === "missing" || this.selectedFolder?.revision !== this.selected?.revision;
  }

  get selectedDetail() {
    if (!this.selected || this.unavailable) return undefined;
    return this.online === this.selected ? "online" : this.details.get(this.selected);
  }

  get canPlace() {
    return !!this.selected && !this.unavailable && typeof this.selectedDetail !== "string";
  }

  get enterAdds() {
    if (this.active < 0) return false;
    const row = this.row(this.active);
    return !!row && this.isSelected(row) && this.canPlace;
  }

  isSelected(sound: SoundRef) {
    return this.selected?.root === sound.root && this.selected.id === sound.id && this.selected.revision === sound.revision;
  }

  generation = 0;
  private version = 0;
  private ticket = 0;
  private pick = 0;
  private lastAddPick?: number;
  private listeners = new Set<() => void>();
  private pages = new Map<number, Sound[]>();
  private cursors = new Map<number, number>();
  private pending = new Set<number>();
  private pendingPlay = -1;
  private first = 0;
  private end = 0;
  private connected = false;

  constructor(readonly host: BrowserHost) {
    this.details = new Details(host, gone => {
      if (gone && this.isSelected(gone)) this.clearSelection();
      else this.changed();
    });
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  snapshot = () => this.version;

  private changed() {
    this.version++;
    this.listeners.forEach(notify => notify());
  }

  connect() {
    this.connected = true;
    const unwatch = this.host.watch((folders, notice, help) => {
      const current = this.folder;
      const firstPersonal = current?.id === starterRoot && this.folders.length === 1 && folders.length > 1;
      this.folders = folders;
      this.notice = notice ?? "";
      this.noticeHelp = help;
      const voice = this.voice;
      if (voice && !folders.some(f => f.id === voice.root)) this.stop();
      const source = this.selectedFolder;
      if (this.selected && !source) this.clearSelection();
      if (this.selected && source && this.unavailable) {
        if (source.status === "missing") this.checking = undefined;
        else this.refreshSelection(this.selected, source.revision);
      }
      if (firstPersonal) {
        this.stop();
        this.text = "";
        this.category = "All";
      }
      this.folder = firstPersonal ? folders[0] : folders.find(f => f.id === current?.id) ?? folders[0];
      if (current?.id !== this.folder?.id || current?.revision !== this.folder?.revision ||
          current?.status !== this.folder?.status && this.folder?.status === "missing") {
        this.resetResults();
      } else {
        this.changed();
      }
    });
    return () => {
      this.connected = false;
      this.retirePlacements();
      unwatch();
      this.stop();
      this.clearSelection();
      this.folder = undefined;
      this.generation++;
    };
  }

  retirePlacements() {
    const retired = this.placements;
    this.placements = [];
    this.swaps = [];
    if (this.panel) this.panel.added = undefined;
    this.pendingUndo.show(null);
    this.receipt = undefined;
    this.host.cancelPlacement?.(true);
    this.finishProgress?.();
    for (const item of retired) item.done();
    if (retired.length > 1) return placementProblem("notAdded", retired.length + " sounds").message;
    const sound = retired[0]?.source;
    return sound && placementProblem("notAdded", sound.name, sound.swap).message;
  }

  private refreshSelection(sound: Sound, revision: number) {
    const next = { ...sound, revision };
    if (this.checking?.revision === revision) return;
    this.checking = next;
    const current = () => this.checking === next && this.selected === sound && this.selectedFolder?.revision === revision;
    void this.host.contains(reference(next)).then(found => {
      if (!current()) return;
      this.checking = undefined;
      if (!found) this.clearSelection();
      else {
        this.selected = next;
        this.host.waiting(next);
        this.changed();
      }
    }, () => {
      if (!current()) return;
      this.checking = undefined;
      this.message = { text: "Couldn’t check this sound. Refresh the folder." };
      this.changed();
    });
  }

  get filtered() { return this.category !== "All" || !!this.text.trim(); }
  get hasMore() { return this.filtered && this.count > 0 && this.count % pageSize === 0 && this.cursors.has(this.count / pageSize); }
  get resultSize() { return this.hasMore ? -1 : this.count; }
  get auditionPending() { return this.playing || this.pendingPlay >= 0 || this.repeatTimer !== undefined; }
  get loading() { return this.pending.size > 0; }

  selectFolder(id: number) {
    const folder = this.folders.find(f => f.id === id);
    if (!folder || folder === this.folder) return;
    this.folder = folder;
    this.stop();
    this.resetResults();
  }

  filter(text: string, category = this.category) {
    this.text = limitQuery(text);
    this.category = category;
    this.stop();
    this.resetResults();
  }

  private cancelMove() {
    clearTimeout(this.repeatTimer);
    this.repeatTimer = undefined;
    this.pendingPlay = -1;
  }

  private resetResults() {
    this.cancelMove();
    this.failedPage = undefined;
    this.generation++;
    this.active = -1;
    this.pages.clear();
    this.pending.clear();
    this.first = this.end = 0;
    this.cursors = new Map([[0, 0]]);
    this.count = this.filtered ? 0 : this.folder?.sounds ?? 0;
    this.message = undefined;
    if (this.folder?.sounds) this.fetch(0);
    this.changed();
  }

  row(index: number) {
    return this.pages.get(Math.floor(index / pageSize))?.[index % pageSize];
  }

  range(first: number, end: number) {
    this.first = first;
    this.end = end;
    if (end <= first) return;
    const from = Math.floor(first / pageSize);
    const through = Math.floor((end - 1) / pageSize);
    for (let page = from; page <= through; page++) this.fetch(page);
    if (end % pageSize === 0 || end % pageSize > pageSize - 8) this.fetch(through + 1);
  }

  private fetch(page: number) {
    const folder = this.folder;
    const start = this.filtered ? this.cursors.get(page) : page * pageSize;
    if (this.pending.size >= 3 || !folder || start === undefined || start >= folder.sounds ||
        this.pages.has(page) || this.pending.has(page)) return;
    const generation = this.generation;
    this.pending.add(page);
    this.host.search({ root: folder.id, revision: folder.revision, text: this.text, category: this.category, start })
      .then(({ hits, next }) => {
        if (generation !== this.generation) return;
        this.pending.delete(page);
        if (this.failedPage === page) this.failedPage = undefined;
        this.pages.set(page, hits);
        if (next !== null) this.cursors.set(page + 1, next);
        if (this.filtered) this.count = Math.max(this.count, page * pageSize + hits.length);
        if (this.pages.size > 4) {
          const current = Math.floor(this.first / pageSize);
          const farthest = [...this.pages.keys()].sort((a, b) => Math.abs(b - current) - Math.abs(a - current))[0];
          this.pages.delete(farthest);
        }
        if (this.pendingPlay >= 0 && this.row(this.pendingPlay)) this.audition(this.pendingPlay);
        // A fast scroll may have moved past all three outstanding requests.
        this.range(this.first, this.end);
        this.changed();
      }, () => {
        if (generation !== this.generation) return;
        this.pending.delete(page);
        this.failedPage = page;
        this.changed();
      });
  }

  move(index: number, repeat = false) {
    if (index < 0 || index >= this.count || index === this.active) return;
    this.stop();
    this.active = index;
    if (repeat) {
      this.repeatTimer = setTimeout(() => this.release(), 120);
      this.changed();
    } else this.playActive();
  }

  release() {
    if (this.repeatTimer === undefined) return;
    clearTimeout(this.repeatTimer);
    this.repeatTimer = undefined;
    this.playActive();
  }

  enter(fromSearch = false, repeat = false) {
    if (repeat || !this.count) return;
    const index = fromSearch || this.active < 0 ? 0 : this.active;
    const sound = this.row(index);
    if (!fromSearch && this.active >= 0 && sound && this.isSelected(sound)) {
      void this.place();
      return;
    }
    this.stop();
    this.active = index;
    this.playActive();
  }

  private playActive() {
    if (this.row(this.active)) this.audition(this.active);
    else {
      this.pendingPlay = this.active;
      this.fetch(Math.floor(this.active / pageSize));
      this.changed();
    }
  }

  audition(index: number, toggle = false) {
    const sound = this.row(index);
    if (!sound) return;
    this.active = index;
    this.listen(sound, toggle);
  }

  listen(sound: Sound, toggle = true) {
    const stop = toggle && this.playing && this.isSelected(sound);
    this.stop();
    if (stop) return;
    this.message = undefined;
    this.pick++;
    this.online = undefined;
    this.checking = undefined;
    this.selected = sound;
    this.host.waiting(sound);
    if (this.unavailable) {
      this.changed();
      return;
    }
    this.details.retryOnline(sound);
    const ticket = ++this.ticket;
    this.voice = sound;
    this.changed();
    void this.host.preview(reference(sound), ticket).then(
      () => this.finish(ticket),
      reason => this.finish(ticket, reason === "gone" ? "gone" : reason === "online" ? "online" : "failed"),
    );
  }

  private finish(ticket: number, message: "gone" | "online" | "failed" | "" = "") {
    if (ticket !== this.ticket) return;
    const voice = this.voice;
    this.voice = undefined;
    if (!voice || !this.isSelected(voice)) return this.changed();
    if (message === "gone") return this.clearSelection();
    if (message === "online") this.online = this.selected;
    this.message = message ? { text: message === "online" ? cloudNotice : unreadableNotice } : undefined;
    this.changed();
  }

  stop() {
    this.cancelMove();
    if (this.playing) {
      this.host.stop(this.ticket++);
      this.voice = undefined;
      this.changed();
    }
  }

  putBack(sound: SoundRef) {
    // The rack can still show the previous pick while rapid auditions settle.
    if (!this.isSelected(sound)) return;
    this.stop();
    this.clearSelection();
  }

  clearSelection() {
    if (this.selected) this.host.waiting(null);
    this.checking = undefined;
    this.online = undefined;
    this.selected = undefined;
    this.message = undefined;
    this.changed();
  }

  private refuse(reason: unknown, sound?: NoticeSound, target?: SoundRef) {
    const { message, code } = placementProblem(reason, sound?.name || undefined, sound?.swap);
    if (!message) return;
    this.message = { text: message, missing: code === "missing" ? target : undefined };
    this.host.report({ kind: "refused", text: message, sound });
    this.changed();
  }

  // Capture the pick, project and destination at the gesture, before a slow
  // earlier sound can change the visible list or the current project.
  async place(request?: Placement) {
    if (!this.connected) return;
    const sound = request?.sound ?? this.selected;
    if (!sound) return this.refuse("gone");
    const picked = this.isSelected(sound);
    const name = soundName(sound.name ?? (picked ? this.selected?.name : undefined) ?? "");
    const swap = request?.destination.kind === "swap" ? request.destination.name : undefined;
    const source = { root: sound.root, id: sound.id, name, swap };
    const detail = picked ? this.selectedDetail : this.details.get(sound);
    if (typeof detail === "string") return this.refuse(detail, source);
    if (picked && this.unavailable) return this.refuse(this.selectedFolder?.status === "missing" ? "missing" : "stale", source, sound);
    const current = this.host.current();
    const origin = request?.project ?? current;
    if (!current || !origin || current.generation !== origin.generation || current.replacements !== origin.replacements) {
      return this.refuse("projectChanged", source);
    }
    if (this.placements.length > maxWaiting) return this.refuse("queueFull", source);
    const item: Placement = {
      sound: reference(sound),
      project: { generation: origin.generation, replacements: origin.replacements },
      destination: copyDestination(request?.destination ?? { kind: "append" }),
    };
    this.cancelMove();
    if (this.message) {
      this.message = undefined;
      this.changed();
    }
    // Capture at the gesture, even if another sound still owns preparation.
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const entry: PendingPlacement = { request: item, source, started: performance.now(), pick: picked ? this.pick : undefined, done, finished };
    if (item.destination.kind === "append") entry.panel = this.panel;
    this.placements.push(entry);
    if (this.host.undoHead) {
      finishAdjustments();
      const undo = pendingSound(name, swap);
      entry.undo = undo;
      entry.reading = this.host.undoHead().then(token => {
        // An earlier placement may already have supplied a fresher head.
        if (entry.undo === undo) this.updateUndo(entry, { token });
      }, () => undefined);
      this.pendingUndo.show(undo);
    }
    if (this.placements.length === 1) void this.drain(this.placements);
    return finished;
  }

  addClick(detail: number) {
    if (!this.canPlace || (detail > 1 && this.lastAddPick === this.pick)) return;
    this.lastAddPick = this.pick;
    void this.place();
  }

  cancelPlacement() {
    if (!this.host.cancelPlacement?.()) return false;
    this.finishProgress?.();
    return true;
  }

  private updateUndo(item: PendingPlacement, change: Pick<PendingSound, "token" | "sent">) {
    if (!item.undo) return;
    const previous = item.undo;
    item.undo = { ...previous, ...change };
    item.reading = undefined;
    if (this.pendingUndo.snapshot() === previous) this.pendingUndo.show(item.undo);
  }

  sentPlacement() {
    const item = this.placements[0];
    if (item) this.updateUndo(item, { sent: true });
  }

  acceptedPlacement(token?: string, added?: number) {
    const panel = this.placements[0]?.panel;
    if (panel && added !== undefined) panel.added = added;
    const id = this.placements[0]?.undo?.id;
    // A read-back proves the new sound landed but cannot replace an earlier
    // press's exact receipt. The native head still checks that token.
    if (id && token) this.receipt = { id, token };
    // Even an intervening step is now below this placement in native history (#1520).
    for (const item of this.placements.slice(1)) this.updateUndo(item, { token });
  }

  // null consumes the press. Otherwise continue through normal history,
  // with an exact native token for a press that straddled publication.
  async undoPending(token?: string): Promise<string | null | undefined> {
    const item = this.placements.at(-1);
    const target = item?.undo;
    const fromButton = isSoundUndo(token);
    if (fromButton && token !== target?.id) return this.receipt?.id === token ? this.receipt?.token ?? null : null;
    if (!item || !target || !this.host.undoHead) return token;
    const origin = item.request.project;
    const now = await this.host.undoHead().catch(() => undefined);
    // An earlier placement can publish a new baseline during the queued read.
    await item.reading;
    if (!sameProject(this.host.current(), origin)) return null;
    if (this.receipt?.id === target.id) return this.receipt.token;
    if (!item.undo || this.pendingUndo.snapshot() !== item.undo) return null;
    if (now === undefined) {
      this.host.report({ kind: "refused", text: "Couldn’t check the last edit. Try Undo again." });
      return null;
    }
    if (!soundIsNext(item.undo, now)) return fromButton ? null : token;
    const at = this.placements.length - 1;
    if (at === 0) {
      if (!this.host.cancelUnsent?.()) {
        await item.finished;
        return sameProject(this.host.current(), origin) && this.receipt?.id === target.id ? this.receipt.token : null;
      }
      this.finishProgress?.();
      item.undo = undefined;
    } else {
      this.placements.splice(at, 1);
      item.done();
    }
    this.pendingUndo.show(this.placements.at(-1)?.undo ?? null);
    this.host.report({ kind: "cancelled", text: item.source.swap
      ? item.source.swap + " keeps its sound." : (item.source.name || "The sound") + " wasn’t added." });
    return null;
  }

  private showProgress(item: PendingPlacement) {
    if (!this.host.progress) return;
    let hide: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      if (this.placements[0] !== item || !sameProject(this.host.current(), item.request.project)) return;
      const target = item.request.destination;
      hide = this.host.progress?.(target.kind === "swap" ? "Swapping the sound of " + target.name + "…" :
        item.source.name ? "Adding " + item.source.name + "…" : "Adding sound…");
    };
    this.finishProgress = () => {
      clearTimeout(timer);
      this.finishProgress = undefined;
      hide?.();
    };
    const remaining = item.started + 300 - performance.now();
    if (remaining <= 0) show();
    else timer = setTimeout(show, remaining);
  }

  // Only placements wait here. Unrelated project edits remain independent.
  private async drain(queue: PendingPlacement[]) {
    while (queue.length && queue === this.placements) {
      const { request, source, pick, done } = queue[0];
      const { sound, project, destination } = request;
      try {
        // A description can finish while this request waits behind another.
        const detail = this.isSelected(sound) ? this.selectedDetail : this.details.get(sound);
        if (typeof detail === "string") throw detail;
        this.showProgress(queue[0]);
        const result = await this.host.place(sound, { project,
          destination: destination.kind === "swap" ? this.resolveSwap(destination) : destination });
        if (queue !== this.placements) return;
        if (result) {
          this.acceptedPlacement();
          this.host.report({ kind: "added", sound: source,
            text: completionNotice("Added " + (source.name || "sound"), result.escapeAfterSend, destination.kind === "append") });
        }
        if (pick === this.pick && this.selected) this.clearSelection();
      } catch (reason) {
        if (queue !== this.placements) return;
        const { code } = placementProblem(reason);
        if (code === "gone" && pick === this.pick && this.isSelected(sound)) this.clearSelection();
        if (code === "online" && pick === this.pick && this.isSelected(sound)) this.online = this.selected;
        this.refuse(reason, source, sound);
      } finally {
        if (queue === this.placements) this.finishProgress?.();
        queue.shift();
        if (queue === this.placements && !queue.length) this.pendingUndo.show(null);
        done();
      }
    }
  }

  async manage(action: "choose" | "refresh" | "cancel" | "remove", target = this.folder) {
    const current = this.folders.find(folder => folder.id === target?.id);
    if (action !== "choose") {
      if (!current || !target || current.revision !== target.revision || current.status !== target.status) return;
      if (this.message?.missing?.root === current.id) {
        this.message = undefined;
        this.changed();
      }
    }
    try {
      if (action === "choose") await this.host.choose();
      else if (current && current.id !== starterRoot) await this.host[action](current.id);
    } catch {
      if (this.connected && this.folder?.id === current?.id) {
        this.message = { text: folderNotice };
        this.changed();
      }
    }
  }
}
