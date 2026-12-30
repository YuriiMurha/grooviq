import type { ChannelView, Edit, ProjectView } from "../api/project";

type MixChange = Partial<Pick<ChannelView, "volume" | "pan" | "mute" | "solo">>;
export type SessionEdit = Edit | { kind: "changeChannelMix"; channel: number; change: MixChange };

/** The native command replaces all four controls. Fill in the untouched ones
 * from the last accepted reply when this edit reaches the front of the queue. */
export function resolveSessionEdit(edit: SessionEdit, view: ProjectView | null, generation: number): Edit | undefined {
  if (edit.kind !== "changeChannelMix") return edit;
  if (view?.generation !== generation) return;
  const row = view.channels.find(channel => channel.id === edit.channel);
  if (!row) return;
  return {
    kind: "setChannelMix",
    channel: row.id,
    volume: edit.change.volume ?? row.volume,
    pan: edit.change.pan ?? row.pan,
    mute: edit.change.mute ?? row.mute,
    solo: edit.change.solo ?? row.solo,
  };
}

/** Notes-changed can request a read of a revision we already published. That
 * read must wait its turn without holding Quit or counting as a new edit. */
export async function runSessionView(
  command: () => Promise<ProjectView>,
  read: () => Promise<ProjectView>,
  unanswered: { current: number },
  enqueue: (work: () => Promise<void>) => Promise<void>,
  enqueueMutation: (work: () => Promise<void>) => Promise<void>,
  adopt: (view: ProjectView, readback: boolean) => void,
) {
  const readback = command === read;
  if (!readback) unanswered.current++;
  try {
    await (readback ? enqueue : enqueueMutation)(async () => adopt(await command(), readback));
  } finally {
    if (!readback) unanswered.current--;
  }
}
