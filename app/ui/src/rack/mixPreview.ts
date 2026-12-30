import { invokeCommand } from "../api/ipc";
import { PreviewFrames } from "../project/previewFrames";
import type { ProjectStamp } from "../project/context";
import type { PreviewQueue } from "../project/previewQueue";

export type RackField = "volume" | "pan";
type Target = { origin: ProjectStamp; channel: number; field: RackField };
type Adapter = {
  enqueue: PreviewQueue;
  send: (generation: number, channel: number, field: RackField, value: number | null) => Promise<void>;
};

export function rackMixPreview(enqueue: PreviewQueue) {
  return new MixPreview({
    enqueue,
    send: async (generation, channel, field, value) => { await invokeCommand("channel_mix_live", { generation, channel, field, value }); },
  });
}

/** One frame per control and at most one waiting move behind other session work.
 * A restore takes its own place in the same lane, after any ordinary release edit. */
export class MixPreview {
  private frames: PreviewFrames<Target>;

  constructor(private adapter: Adapter, schedule?: (run: () => void) => number, cancel?: (id: number) => void) {
    this.frames = new PreviewFrames<Target>(
      (t, run) => adapter.enqueue(t.origin, t.channel, run),
      (t, value) => adapter.send(t.origin.generation, t.channel, t.field, value), schedule, cancel,
    );
  }

  update = (origin: ProjectStamp, channel: number, field: RackField, value: number | null) => {
    const key = `${origin.generation}:${channel}:${field}`;
    if (value !== null) return this.frames.move(key, { origin, channel, field }, value);
    const sent = this.frames.end(key);
    if (sent) void this.adapter.enqueue(sent.origin, channel, () => this.adapter.send(sent.origin.generation, channel, field, null));
  };
}
