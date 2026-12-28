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
  watch: (update: (folders: readonly Folder[], notice?: string) => void) => () => void;
  choose: () => Promise<void>;
  refresh: (id: number) => Promise<void>;
  cancel: (id: number) => Promise<void>;
  remove: (id: number) => Promise<void>;
  search: (request: Query) => Promise<Page>;
  describe: (sound: SoundRef) => Promise<Detail>;
  // Resolve on natural completion or stop. A newer ticket supersedes any pending decode.
  preview: (sound: SoundRef, ticket: number) => Promise<void>;
  stop: (ticket: number) => void;
  waiting: (sound: Sound | null) => void;
  place: (sound: Sound) => Promise<void>;
}

export const pageSize = 128;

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
  const end = Array.from(characters.segment(stem), part => part.index).at(-8) ?? 0;
  return [stem.slice(0, end), stem.slice(end)] as const;
}

export function time(seconds: number) {
  if (seconds < 1) return Math.round(seconds * 1000) + " ms";
  if (seconds < 60) return seconds.toFixed(2) + " s";
  const whole = Math.round(seconds);
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

export function busy(folder: Folder) {
  return ["scanning", "queued", "stalled"].includes(folder.status);
}

export function problem(folder: Folder) {
  switch (folder.status) {
    case "missing": return "Drive missing. Reconnect it and refresh.";
    case "unreadable": return "Can’t read this folder. Check access and refresh.";
    case "failed": return "Scan failed. Try refreshing this folder.";
    case "cancelled": return "Scan cancelled. Refresh to try again.";
    case "stalled": return "Drive not answering.";
    case "queued": return "Waiting to scan…";
    case "scanning": return "Scanning · " + (folder.scanned ?? 0).toLocaleString("en-US") + " sounds";
    default: return folder.warning;
  }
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
  playing = false;
  placing = false;
  notice = "";
  error = "";
  generation = 0;
  private version = 0;
  private ticket = 0;
  private pick = 0;
  private listeners = new Set<() => void>();
  private pages = new Map<number, Sound[]>();
  private cursors = new Map<number, number>();
  private pending = new Set<number>();
  private pendingPlay = -1;
  private first = 0;
  private end = 0;
  private connected = false;

  constructor(readonly host: BrowserHost) {}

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
    const unwatch = this.host.watch((folders, notice) => {
      const current = this.folder;
      this.folders = folders;
      this.notice = notice ?? "";
      this.folder = folders.find(f => f.id === current?.id) ?? folders[0];
      if (current?.id !== this.folder?.id || current?.revision !== this.folder?.revision ||
          current?.status !== this.folder?.status && this.folder?.status === "missing") {
        this.reset();
      } else {
        this.changed();
      }
    });
    return () => {
      this.connected = false;
      unwatch();
      this.clearSelection();
      this.folder = undefined;
      this.generation++;
    };
  }

  get filtered() { return this.category !== "All" || !!this.text.trim(); }
  get hasMore() { return this.filtered && this.count > 0 && this.count % pageSize === 0 && this.cursors.has(this.count / pageSize); }
  get auditionPending() { return this.playing || this.pendingPlay >= 0; }
  get loading() { return this.pending.size > 0; }

  selectFolder(id: number) {
    const folder = this.folders.find(f => f.id === id);
    if (!folder || folder === this.folder) return;
    this.folder = folder;
    this.reset();
  }

  filter(text: string, category = this.category) {
    this.text = text;
    this.category = category;
    this.reset();
  }

  private reset() {
    this.clearSelection();
    this.generation++;
    this.active = -1;
    this.pages.clear();
    this.pending.clear();
    this.first = this.end = 0;
    this.cursors = new Map([[0, 0]]);
    this.count = this.filtered ? 0 : this.folder?.sounds ?? 0;
    this.error = "";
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
        this.error = "Can’t load these sounds. Refresh the folder.";
        this.changed();
      });
  }

  move(index: number) {
    if (index < 0 || index >= this.count || index === this.active) return;
    this.active = index;
    if (this.row(index)) this.audition(index);
    else {
      this.stop();
      this.pendingPlay = index;
      this.fetch(Math.floor(index / pageSize));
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
    const stop = toggle && this.playing && sound.id === this.selected?.id;
    this.stop();
    if (stop) return;
    this.error = "";
    this.pick++;
    this.selected = sound;
    const missing = this.folder?.status === "missing";
    this.host.waiting(missing ? null : sound);
    if (missing) {
      this.changed();
      return;
    }
    const ticket = ++this.ticket;
    this.playing = true;
    this.changed();
    void this.host.preview(sound, ticket).then(
      () => this.finish(ticket),
      reason => this.finish(ticket, reason === "online" ? "Only in the cloud. Download it first." : "Can’t play this sound. Try another file."),
    );
  }

  private finish(ticket: number, message = "") {
    if (ticket !== this.ticket) return;
    this.playing = false;
    this.error = message;
    if (message) this.host.waiting(null);
    this.changed();
  }

  stop() {
    this.pendingPlay = -1;
    if (!this.playing) return;
    this.host.stop(this.ticket++);
    this.playing = false;
    this.changed();
  }

  clearSelection() {
    this.stop();
    if (this.selected) this.host.waiting(null);
    this.selected = undefined;
    this.error = "";
    this.changed();
  }

  async place(sound = this.selected) {
    if (!sound || this.placing || this.folder?.status === "missing") return;
    this.stop();
    const generation = this.generation;
    const pick = this.pick;
    this.placing = true;
    this.error = "";
    this.changed();
    try {
      await this.host.place(sound);
      if (this.connected && generation === this.generation && pick === this.pick && this.selected?.id === sound.id) {
        this.clearSelection();
      }
    } catch (reason) {
      if (this.connected && this.generation === generation && this.pick === pick) {
        this.error = reason === "online" ? "Only in the cloud. Download it first." : "Couldn’t add this sound. Try again.";
      }
    } finally {
      this.placing = false;
      this.changed();
    }
  }

  async manage(action: "choose" | "refresh" | "cancel" | "remove") {
    const current = this.folder;
    try {
      if (action === "choose") await this.host.choose();
      else if (current) await this.host[action](current.id);
    } catch {
      if (this.connected && this.folder?.id === current?.id) {
        this.error = "Couldn’t update sound folders. Try again.";
        this.changed();
      }
    }
  }
}
