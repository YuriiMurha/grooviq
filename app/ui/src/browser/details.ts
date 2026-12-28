import type { BrowserHost, Detail, SoundRef } from "./browser";

function key(sound: SoundRef) {
  return sound.root + ":" + sound.revision + ":" + sound.id;
}

// The queue consists only of current requests from mounted rows and the card.
// Scrolling replaces demand before it can turn into a backlog of file reads.
export class Details {
  private cache = new Map<string, Detail>();
  private running = new Set<string>();
  private visible = new Set<SoundRef>();
  // A failed read belongs to these subscriptions, never to the sound itself.
  private failed = new WeakSet<SoundRef>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private host: BrowserHost, private changed: (gone?: SoundRef) => void) {}

  get(sound: SoundRef) { return this.cache.get(key(sound)); }

  // Downloading can change availability without changing the index revision.
  retryOnline(sound: SoundRef) {
    if (this.get(sound) !== "online") return;
    this.cache.delete(key(sound));
    this.pump();
  }

  request(sound: SoundRef) {
    // Each consumer owns one subscription even when both refer to the same row.
    const ref = { root: sound.root, revision: sound.revision, id: sound.id };
    this.visible.add(ref);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, 60);
    return () => {
      this.visible.delete(ref);
      if (!this.visible.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
  }

  private pump() {
    if (this.timer !== undefined) return;
    for (const ref of [...this.visible].reverse().slice(0, 128)) {
      if (this.running.size >= 3) break;
      const id = key(ref);
      if (this.running.has(id) || this.cache.has(id) || this.failed.has(ref)) continue;
      this.running.add(id);
      void this.host.describe(ref).then(
        detail => this.finish(id, detail),
        reason => this.finish(id, undefined, reason === "gone" ? ref : undefined),
      );
    }
  }

  private finish(id: string, detail?: Detail, gone?: SoundRef) {
    this.running.delete(id);
    const needed = new Set(Array.from(this.visible, key).reverse().slice(0, 128));
    if (detail === undefined) {
      // Mark both row and card before pumping. A new mount can retry.
      for (const ref of this.visible) {
        if (key(ref) === id) this.failed.add(ref);
      }
      if (gone && needed.has(id)) this.changed(gone);
    } else if (needed.has(id)) {
      this.cache.set(id, detail);
      if (this.cache.size > 128) {
        for (const old of this.cache.keys()) {
          if (!needed.has(old)) { this.cache.delete(old); break; }
        }
      }
      this.changed();
    }
    this.pump();
  }
}
