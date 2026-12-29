import { PreviewFrames } from "../project/previewFrames";

export type FaderTarget = Readonly<{ generation: number; track: number; field: "level" | "pan" }>;
const strip = (t: FaderTarget) => `${t.generation}:${t.track}`;
const key = (t: FaderTarget) => `${strip(t)}:${t.field}`;

export class FaderPreview {
  private frames: PreviewFrames<FaderTarget>;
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

  drop(t: FaderTarget) { this.frames.end(key(t)); }

  cancel(t: FaderTarget) {
    if (!this.frames.end(key(t))) return;
    return this.order(t, async before => { await before; await this.send(t, null); });
  }

  release(t: FaderTarget, value: number, enqueue: (before?: Promise<void>) => Promise<boolean>) {
    const sent = this.frames.lastSent(key(t));
    this.frames.end(key(t));
    // The session ends only a matching hold. Pointer-up may beat the last frame.
    if (sent !== undefined && sent !== value) {
      void this.order(t, async before => { await before; await this.send(t, value); });
    }
    // Reserve the project queue now. The queued edit waits for the strip, never the reverse.
    return this.order(t, enqueue);
  }

  private order<T>(t: FaderTarget, enqueue: (before?: Promise<void>) => Promise<T>) {
    const id = strip(t);
    const result = enqueue(this.tails.get(id));
    const done = () => { if (this.tails.get(id) === tail) this.tails.delete(id); };
    const tail = result.then(done, done);
    this.tails.set(id, tail);
    return result;
  }
}
