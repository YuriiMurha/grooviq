import { ADJUSTMENT_PAUSE_MS } from "../project/keyAdjustment";

export interface TempoCommands {
  /** Queue on the same lane as commit. Null restores the project's current tempo. */
  live(bpm: number | null): Promise<boolean>;
  commit(bpm: number): Promise<boolean>;
}

interface Preview {
  commands: TempoCommands;
  value: number;
  sending: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Optimistic stepping follows the latest request; only its reply may roll it back. */
export class TempoCommit {
  private requested: number;
  private accepted: number;
  private serial = 0;
  private pending = false;
  private active?: Preview;
  constructor(bpm: number, private readonly shown: (value: number | null) => void = () => {}) {
    this.requested = this.accepted = bpm;
  }
  get target() { return this.active?.value ?? this.requested; }
  get moving() { return this.active !== undefined; }
  observe(bpm: number) {
    this.accepted = bpm;
    if (!this.pending) this.requested = bpm;
  }
  reset(bpm: number) {
    this.take();
    this.serial++;
    this.pending = false;
    this.requested = this.accepted = bpm;
    this.shown(null);
  }
  preview(value: number, commands: TempoCommands, wheel = false) {
    if (!this.active && value === this.requested) return;
    const gesture: Preview = this.active ??= { commands, value, sending: false };
    if (gesture.timer !== undefined) clearTimeout(gesture.timer);
    if (wheel) gesture.timer = setTimeout(() => {
      if (gesture === this.active) void this.finish();
    }, ADJUSTMENT_PAUSE_MS);
    gesture.value = value;
    this.shown(value);
    if (!gesture.sending) this.flush(gesture);
  }
  private flush(gesture: Preview) {
    const value = gesture.value;
    gesture.sending = true;
    void gesture.commands.live(value).catch(() => false).then(() => {
      gesture.sending = false;
      if (gesture === this.active && gesture.value !== value) this.flush(gesture);
    });
  }
  private take() {
    const gesture = this.active;
    this.active = undefined;
    if (gesture?.timer !== undefined) clearTimeout(gesture.timer);
    return gesture;
  }
  cancel() {
    const gesture = this.take();
    if (!gesture) return;
    void gesture.commands.live(null).catch(() => false);
    this.shown(null);
  }
  async finish() {
    const gesture = this.active;
    if (!gesture) return;
    if (gesture.value === this.requested) return this.cancel();
    this.take();
    await this.send(gesture.value, gesture.commands.commit, gesture.commands.live);
  }
  async send(next: number, commit: TempoCommands["commit"], restore?: TempoCommands["live"]): Promise<void> {
    if (next === this.requested) return;
    this.requested = next;
    const request = ++this.serial;
    this.pending = true;
    this.shown(next);
    const ok = await commit(next).catch(() => false);
    if (request !== this.serial) return;
    this.pending = false;
    if (ok) this.accepted = next;
    this.requested = this.accepted;
    if (!this.active) {
      if (!ok) void restore?.(null).catch(() => false);
      this.shown(null);
    }
  }
}
