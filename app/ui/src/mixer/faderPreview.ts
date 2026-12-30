import { PreviewFrames } from "../project/previewFrames";

export type FaderTarget = Readonly<{ generation: number; track: number; field: "level" | "pan" }>;
export type FaderRelease = {
  kind: "release"; target: FaderTarget; value: number; before?: Promise<void>; answered: boolean;
};
const strip = (t: FaderTarget) => `${t.generation}:${t.track}`;
const key = (t: FaderTarget) => `${strip(t)}:${t.field}`;

export class FaderPreview {
  private frames: PreviewFrames<FaderTarget>;
  private releases = new Map<string, { value: number; restored: boolean }>();
  private tails = new Map<string, Promise<void>>();

  constructor(
    private send: (t: FaderTarget, value: number | null) => Promise<void>,
    schedule?: (run: () => void) => number, cancel?: (id: number) => void,
  ) {
    this.frames = new PreviewFrames<FaderTarget>(
      (t, run) => this.order(t, before => before ? before.then(run) : run()), send, schedule, cancel,
    );
  }

  move(t: FaderTarget, value: number) { this.frames.move(key(t), t, value); }

  drop(t: FaderTarget) {
    this.frames.end(key(t));
    this.releases.delete(key(t));
  }

  cancel(t: FaderTarget) {
    const id = key(t);
    if (!this.frames.end(id)) return;
    const pending = this.releases.get(id);
    return this.order(t, async before => {
      await before;
      // Escape returns to the preceding release even before it reaches storage.
      if (pending && this.releases.get(id) === pending) {
        pending.restored = true;
        await this.send(t, pending.value);
      } else await this.send(t, null);
    });
  }

  async release(t: FaderTarget, value: number, enqueue: (release: FaderRelease) => Promise<boolean>) {
    const id = key(t);
    const sent = this.frames.lastSent(id);
    this.frames.end(id);
    // The session ends only a matching hold. Pointer-up may beat the last frame.
    if (sent !== value && (sent !== undefined || this.releases.has(id))) {
      void this.order(t, async before => { await before; await this.send(t, value); });
    }
    const pending = { value, restored: false };
    this.releases.set(id, pending);
    // Reserve the project queue now. The queued edit waits for the strip, never the reverse.
    const release: FaderRelease = { kind: "release", target: t, value, before: this.tails.get(strip(t)), answered: false };
    try {
      return await enqueue(release);
    } finally {
      if (this.releases.get(id) === pending) {
        // Escape can send its restore after the native edit but before its reply.
        if (pending.restored || !release.answered) await this.restoreUnlessMoved(t, pending);
        else this.releases.delete(id);
      }
    }
  }

  // The release stays pending until its restore runs, so a step in between still corrects the hold.
  private restoreUnlessMoved(t: FaderTarget, pending: { value: number; restored: boolean }) {
    const id = key(t);
    return this.order(t, async before => {
      await before;
      if (this.releases.get(id) !== pending) return;
      this.releases.delete(id);
      if (this.frames.lastSent(id) === undefined) await this.send(t, null);
    });
  }

  private order(t: FaderTarget, enqueue: (before?: Promise<void>) => Promise<void>) {
    const id = strip(t);
    const result = enqueue(this.tails.get(id));
    const done = () => { if (this.tails.get(id) === tail) this.tails.delete(id); };
    const tail = result.then(done, done);
    this.tails.set(id, tail);
    return result;
  }
}
