import { LiveCoalescer } from "../devices/controls/paramDrag";

type Hold<T> = { target: T; value: number; queued: boolean; sent: boolean };

/** A frame may wait behind earlier work. Read the newest value only at dispatch. */
export class PreviewFrames<T> {
  private holds = new Map<string, Hold<T>>();
  private live: LiveCoalescer;

  constructor(
    private enqueue: (target: T, run: () => Promise<void>) => void,
    private send: (target: T, value: number) => Promise<void>,
    schedule?: (run: () => void) => number, cancel?: (id: number) => void,
  ) {
    this.live = new LiveCoalescer(key => this.flush(key), schedule, cancel);
  }

  move(key: string, target: T, value: number) {
    if (!Number.isFinite(value)) return;
    const hold = this.holds.get(key);
    if (hold) hold.value = value;
    else this.holds.set(key, { target, value, queued: false, sent: false });
    if (!hold?.queued) this.live.push(key, value);
  }

  end(key: string): T | undefined {
    this.live.settle(key);
    const hold = this.holds.get(key);
    this.holds.delete(key);
    return hold?.sent ? hold.target : undefined;
  }

  private flush(key: string) {
    const hold = this.holds.get(key);
    if (!hold) return;
    hold.queued = true;
    this.enqueue(hold.target, async () => {
      if (this.holds.get(key) !== hold) return;
      hold.queued = false;
      hold.sent = true;
      await this.send(hold.target, hold.value);
    });
  }
}
