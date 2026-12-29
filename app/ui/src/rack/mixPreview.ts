import { invokeCommand } from "../api/ipc";
import { LiveCoalescer } from "../devices/controls/paramDrag";
import type { ProjectContextValue, ProjectStamp } from "../project/context";
import type { ProjectView } from "../api/project";

export type RackField = "volume" | "pan";
type Target = { origin: ProjectStamp; channel: number; field: RackField };
type Hold = Target & { value: number; queued: boolean; sent: boolean };
type PreviewQueue = NonNullable<ProjectContextValue["enqueueMixPreview"]>;

export function previewQueue(
  enqueue: (work: () => Promise<void>) => Promise<void>,
  accepted: () => ProjectView | null,
  replacements: () => number,
  failed: (error: unknown) => void,
): PreviewQueue {
  return (origin, channel, work) => enqueue(async () => {
    const current = () => {
      const view = accepted();
      return view?.generation === origin.generation && replacements() === origin.replacements &&
        view.channels.some(c => c.id === channel);
    };
    if (!current()) return;
    try { await work(); }
    catch (error) { if (current()) failed(error); }
  });
}

type Adapter = {
  enqueue: PreviewQueue;
  send: (channel: number, field: RackField, value: number | null) => Promise<void>;
};

export function rackMixPreview(enqueue: PreviewQueue) {
  return new MixPreview({
    enqueue,
    send: async (channel, field, value) => { await invokeCommand("channel_mix_live", { channel, field, value }); },
  });
}

/** One frame per control and at most one waiting move behind other session work.
 * A restore takes its own place in the same lane, after any ordinary release edit. */
export class MixPreview {
  private holds = new Map<string, Hold>();
  private live: LiveCoalescer;

  constructor(private adapter: Adapter, schedule?: (run: () => void) => number, cancel?: (id: number) => void) {
    this.live = new LiveCoalescer(key => this.flush(key), schedule, cancel);
  }

  update = (origin: ProjectStamp, channel: number, field: RackField, value: number | null) => {
    const key = `${origin.generation}:${channel}:${field}`;
    const hold = this.holds.get(key);
    if (value === null) {
      this.live.settle(key);
      this.holds.delete(key);
      if (hold?.sent) this.queue(hold, () => this.adapter.send(channel, field, null));
      return;
    }
    if (!Number.isFinite(value)) return;
    if (hold) hold.value = value;
    else this.holds.set(key, { origin, channel, field, value, queued: false, sent: false });
    if (!hold?.queued) this.live.push(key, value);
  };

  private flush(key: string) {
    const hold = this.holds.get(key);
    if (!hold) return;
    hold.queued = true;
    this.queue(hold, async () => {
      if (this.holds.get(key) !== hold) return;
      hold.queued = false;
      hold.sent = true;
      await this.adapter.send(hold.channel, hold.field, hold.value);
    });
  }

  private queue(hold: Hold, work: () => Promise<void>) {
    void this.adapter.enqueue(hold.origin, hold.channel, work);
  }
}
