// Where everything an editor sends goes: the engine (live values) and the project (edits: a
// parameter, a preset, anything later), for the project the editor was opened in only. It is
// the standard device edit path. Lint checks resolved value dependencies and the send type
// prevents accidental substitution of raw apply; neither is a sandbox against casts or eval.
// Runtime generation checks also refuse queued edits after project replacement.

import type { TrimAction, TrimReply } from "../api/samplerTrim";
import type { ProjectContextValue } from "../project/context";
import type { ChannelView, Edit } from "../api/project";
import { isProjectReplacing, isProjectReplacementPending, projectGeneration } from "../project/replacement";
import { LiveCoalescer } from "./controls/paramDrag";
import type { GestureSink } from "./paramGestures";

const guardedEdit: unique symbol = Symbol("guarded device edit");
export type GuardedEdit = ((edit: Edit) => Promise<boolean>) & { readonly [guardedEdit]: true };

export interface SinkDeps {
  channel: number;
  /** Sends a live value to the engine (`channelParamLive`). */
  sendLive: (id: string, value: number | null) => Promise<unknown>;
  /** Orders previews and their cancellation with the session's edits. */
  enqueueLive?: (work: () => Promise<void>) => Promise<void>;
  /** Queues a project edit; `still` is asked again when the edit's turn comes. */
  apply: (edit: Edit, still: () => boolean) => Promise<boolean>;
  stored: (id: string) => number;
  /** Session replies can precede the next render, including presets and Undo. */
  acceptedView?: () => { channels: readonly Pick<ChannelView, "id" | "kind" | "synth" | "sampler">[] } | null;
  shown: (moving: Readonly<Record<string, number>>) => void;
  onError: (message: string) => void;
  /** For tests: the animation-frame scheduler of the live coalescer. */
  schedule?: (cb: () => void) => number;
  unschedule?: (handle: number) => void;
}

export function editorSink(d: SinkDeps): {
  sink: GestureSink;
  live: LiveCoalescer;
  /** Sends any project edit under the same guard as the gestures' edits. */
  send: GuardedEdit;
} {
  const generation = projectGeneration();
  // The engine still holds the project this editor was opened in ...
  const ours = () => projectGeneration() === generation;
  // ... and nothing is about to replace it.
  const current = () => ours() && !isProjectReplacing();
  const report = (e: unknown) => d.onError(e instanceof Error ? e.message : String(e));
  // Checked now and again when the queue runs it (it may wait behind an Open).
  const send = (edit: Edit) => current()
    ? d.apply(edit, () => ours() && !isProjectReplacementPending())
    : Promise.resolve(false);
  const enqueue = d.enqueueLive ?? (work => work());
  // A slow edit can span many frames. Keep one waiting move per parameter
  // and discard it if the gesture ends before its turn.
  const waiting = new Map<string, { value: number }>();
  const live = new LiveCoalescer(
    (id, value) => {
      if (!current()) return;
      const previous = waiting.get(id);
      if (previous) { previous.value = value; return; }
      const move = { value };
      waiting.set(id, move);
      void enqueue(async () => {
        if (waiting.get(id) !== move) return;
        waiting.delete(id);
        if (current()) await d.sendLive(id, move.value);
      }).catch(report);
    },
    d.schedule,
    d.unschedule,
  );
  const sink: GestureSink = {
    stored: id => {
      const channel = ours() ? d.acceptedView?.()?.channels.find(c => c.id === d.channel) : undefined;
      return channel?.[channel.kind][id] ?? d.stored(id);
    },
    live: (id, v) => {
      if (current()) live.push(id, v);
    },
    dropLive: (id) => { live.settle(id); waiting.delete(id); },
    // Also while a replacement is on its way: the cancel that starts it puts the engine back on
    // the old project's value. Best effort: the channel may just have been removed.
    restore: (id) => {
      if (ours()) void enqueue(async () => {
        if (ours()) await d.sendLive(id, null).catch(() => {});
      });
    },
    edit: (id, v) => send({ kind: "setInstrumentParam", channel: d.channel, param: id, value: v }),
    shown: d.shown,
  };
  return { sink, live, send: Object.assign(send, { [guardedEdit]: true as const }) };
}

const guardedTrim: unique symbol = Symbol("guarded sampler trim");
export type GuardedTrim = ((action: TrimAction) => Promise<TrimReply | null>) & { readonly [guardedTrim]: true };
/** Only sampler repair commands enter this path; callers cannot substitute arbitrary IPC. */
export function trimSink(channel: number, context: Pick<ProjectContextValue, "trim">): GuardedTrim {
  const generation = projectGeneration();
  const current = () => generation === projectGeneration() && !isProjectReplacing();
  const send = async (action: TrimAction): Promise<TrimReply | null> => {
    if (!current()) return null;
    const reply = await context.trim?.(channel, action, current);
    return current() ? reply ?? null : null;
  };
  return Object.assign(send, { [guardedTrim]: true as const });
}
