import type { Notify } from "../toast/action";
import { nativeLibrary } from "./native";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PlacementReply, PlacementRequest } from "../api/generated/contract";
import { invokeCommand } from "../api/ipc";
import { arrangementView } from "../api/arrangement";
import { projectView } from "../api/project";
import { addedChannel } from "../rack/audioFiles";
import { useDroppedSampler } from "../rack/fileDrop";
import { readArrangement } from "../playlist/store";
import type { PlaylistModel } from "../playlist/usePlaylist";
import { rollEditsUnsettled } from "../roll/commitQueue";
import { invalidateRollHistory, withRollHistoryBarrier } from "../project/noteHistory";
import { registerSettlement, settleProjectEdits, TransitionWork } from "../project/pending";
import { isProjectReplacing, onProjectReplacing, onProjectReplaced, onProjectReplaceFailed } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import type { useSession } from "../project/useSession";
import { BrowserModel, soundName, type Sound } from "./browser";
import { revealPlaylistSound } from "./soundDropTargets";
import { soundDrag, type DragPreview } from "./soundDrag";
import { acceptedClipIds, clipPosition, publishInOrder, waitForDialog } from "./placementBinding";
import { soundNotices, soundSlot } from "./notices";
import { placementHost } from "./host";
import { completionNotice, placementFlow, sameProject } from "./placementFlow";

type Session = ReturnType<typeof useSession>;
type Binding = { session: Session; playlist: PlaylistModel };

function describeClip(destination: { startTick: number; trackName?: string }, { session }: Binding) {
  const view = session.view;
  if (!view) return "";
  const { bar, beat } = clipPosition(destination.startTick, view.timeSignature);
  return " at bar " + bar + ", beat " + beat + (destination.trackName ? " on " + destination.trackName : "");
}

function bind(
  latest: Binding, waiting: (sound: Sound | null) => void,
  reveal: (id: number) => void, toast: Notify, openDropped: ReturnType<typeof useDroppedSampler>,
) {
  const notices = soundNotices();
  const question = soundSlot<{ name: string; notes: number; answer: (yes: boolean) => void }>();
  const stamp = () => latest.session.context.stamp();
  const current = () => latest.session.latest.current.view && !isProjectReplacing() && !modalIsOpen() ? stamp() : null;
  const work = new TransitionWork();
  type Job = { destination: PlacementRequest["destination"]; ticket?: number; expires: number; clips?: number[] | null };
  let pending: Job | undefined;
  const flow = placementFlow<PlacementReply>({
    clear(ticket) {
      if (ticket === undefined || ticket === pending?.ticket) {
        pending = undefined;
        question.snapshot()?.answer(false);
      }
      return invokeCommand("library_clear_placement", { ticket });
    },
    async prepare(request) {
      const job: Job = { destination: request.destination, expires: 0 };
      pending = job;
      try {
        job.ticket = await invokeCommand("library_prepare_placement", { request });
      } catch (reason) {
        const { destination } = request;
        if (destination.kind !== "swap" || !reason || typeof reason !== "object" ||
          !("kind" in reason) || reason.kind !== "confirmSwap" || !("notes" in reason) ||
          typeof reason.notes !== "number" || !Number.isSafeInteger(reason.notes) || reason.notes <= 0) throw reason;
        const notes = reason.notes;
        const valid = () => pending === job && stamp().generation === request.generation;
        await waitForDialog(() => !!current(), valid, performance.now() + 30_000);
        if (!valid()) throw "cancelled";
        const row = latest.session.latest.current.view?.channels.find(c => c.id === destination.channel);
        if (!row || row.sampleRevision !== destination.sampleRevision) throw "samplerChanged";
        const yes = await new Promise<boolean>(resolve => {
          question.show({ name: row.name, notes, answer(accepted) {
            question.show(null);
            resolve(accepted);
          } });
        });
        if (!yes || !valid()) throw "cancelled";
        job.ticket = await invokeCommand("library_prepare_placement", {
          request: { ...request, destination: { ...destination, confirmed: notes } },
        });
      }
      job.expires = performance.now() + 30_000;
      return job.ticket;
    },
    commit(ticket) {
      model.sentPlacement();
      return invokeCommand("library_commit_placement", { ticket });
    },
  }, {
    // Only admission needs an open editor. Once accepted, a temporary
    // dialog does not mean the underlying project has been replaced.
    current: stamp, stamp,
    async settle() {
      const job = pending;
      if (!job) throw "cancelled";
      const origin = stamp();
      const valid = () => pending === job && sameProject(stamp(), origin);
      await waitForDialog(() => !!current(), valid, job.expires);
      return settleProjectEdits(latest.playlist.settleMedia);
    },
    async ordered(edit) {
      const job = pending;
      if (!job) throw "cancelled";
      const origin = stamp();
      const valid = () => pending === job && sameProject(stamp(), origin);
      const captureClips = async () => {
        // Certify accepted pages inside the project queue, before the final
        // pointer and dialog check. React may still show the previous edit.
        const version = await Promise.resolve(latest.playlist.historyStamp()).catch(() => null);
        const { snapshot, requiresRefresh } = latest.playlist.automationContext().state;
        job.clips = version && !requiresRefresh ? acceptedClipIds(snapshot, version, origin.generation) : null;
      };
      return publishInOrder(latest.session.enqueueMutation, work, valid, () => !!current(), edit, job.expires,
        job.destination.kind === "clip" ? captureClips : undefined);
    },
    ids(clip) {
      if (clip) {
        const ids = pending?.clips ?? null;
        if (pending) pending.clips = undefined;
        return ids;
      }
      return latest.session.latest.current.view?.channels.map(channel => channel.id) ?? null;
    },
    async recover(origin, clip, signal) {
      const valid = () => !signal.aborted && sameProject(stamp(), origin);
      const finish = notices.progress(pending?.destination.kind === "swap"
        ? "Checking whether the sound was swapped…" : "Checking whether the sound was added…", signal);
      try {
        const view = await projectView();
        if (!valid() || view.generation !== origin.generation) throw "cancelled";
        latest.session.adopt(view);
        if (!clip) return view.channels.map(channel => channel.id);
        const page = await readArrangement(arrangementView, valid);
        if (!valid() || page.generation !== origin.generation) throw "cancelled";
        // reload enqueues its own read, so this turn must not await it.
        void latest.playlist.reload();
        return page.clips.map(row => row.id);
      } finally { finish(); }
    },
    async publish(reply, origin, late, openFrom) {
      const view = reply.kind === "sampler" ? reply.view : await projectView().catch(() => null);
      if (!sameProject(stamp(), origin) || (view && view.generation !== origin.generation)) return;
      if (view) latest.session.adopt(view);
      else {
        // The clip receipt already proves success. Do not invite a second drop.
        void latest.playlist.reload();
      }
      const added = reply.kind === "sampler" ? openFrom ? addedChannel(openFrom, reply.view) : reply.view.channels.at(-1) : undefined;
      model.acceptedPlacement(reply.undo?.token, added?.id);
      const destination = pending?.destination;
      let message: string;
      if (reply.kind === "sampler" && destination?.kind === "swap") {
        const channel = reply.view.channels.find(c => c.id === destination.channel);
        if (channel?.sampleRevision) model.acceptedSwap(destination, channel.sampleRevision);
        message = "Swapped the sound of " + (channel?.name || "the sampler");
      } else if (reply.kind === "sampler") {
        const { view } = reply;
        const channel = added;
        if (!channel) return;
        reveal(channel.id);
        if (openFrom) openDropped(channel);
        message = "Added " + channel.name;
        if (reply.pattern && destination?.kind === "hit") {
          const { id, revision, name } = reply.pattern;
          invalidateRollHistory({ generation: origin.generation, patternId: id, revision });
          message += " at step " + (destination.step + 1);
          if (id !== view.pattern.id) message += " in " + name;
        }
        if (view.mixerFallback === channel.id) message += ". No free mixer track. Routed to Master";
      } else {
        message = "Added " + (model.placingSound?.name || "audio clip");
        if (destination?.kind === "clip") {
          // The requested track may have filled during preparation. The Playlist
          // reveals the actual row from its next snapshot, without another read.
          revealPlaylistSound(reply.arrangement, destination.track);
          message += describeClip(destination, latest);
        }
      }
      notices.show({ kind: "added", sound: model.placingSound, text: completionNotice(message, late, destination?.kind === "append"), token: reply.undo?.token });
    },
  });
  const host = placementHost({
    ...flow, current: stamp, waiting,
    report: notices.show,
    progress: notices.progress,
  }, nativeLibrary(invokeCommand, toast));
  const model: BrowserModel = new BrowserModel({
    ...host, current, cancelUnsent: flow.cancelUnsent,
    async undoHead() {
      const origin = stamp();
      const read = () => latest.session.enqueue(async () => (await invokeCommand("history_head", { undo: true }))?.token ?? null);
      // A note sent before the drop can still be in the roll's separate queue.
      if (!rollEditsUnsettled()) return read();
      const result = await withRollHistoryBarrier(read, () => sameProject(stamp(), origin));
      if (result.status !== "completed") throw "unsettled";
      return result.value;
    },
  });
  const preview = soundSlot<DragPreview & { text: string }>();
  const drag = soundDrag(model, () => latest.session.latest.current.view, target => {
    if (!target) return preview.show(null);
    const text = target.clip?.reason ?? (target.openSampler ? "Open " + soundName(target.sound.name) + " in Sampler" :
      target.swap ? "Swap the sound of " + target.swap.name :
      target.offTrack ? "Drop on a Playlist track." :
      "Add " + soundName(target.sound.name) + (target.clip ? describeClip(target.clip, latest) :
        target.step !== undefined ? " at step " + (target.step + 1) : " as a new channel"));
    preview.show({ ...target, text });
  });
  return { model, work, flow, latest, drag, notices, preview, question };
}

export function useSoundPlacement(session: Session, playlist: PlaylistModel, toast: Notify) {
  const focusBrowser = useRef<() => void>(null);
  const [waiting, setWaiting] = useState<Sound | null>(null);
  const [reveal, setReveal] = useState<number>();
  const openDropped = useDroppedSampler(session.view);
  const [binding] = useState(() => bind({ session, playlist }, setWaiting, setReveal, toast, openDropped));
  useLayoutEffect(() => { Object.assign(binding.latest, { session, playlist }); }, [binding, session, playlist]);
  useEffect(() => {
    void binding.flow.start();
    const unregister = registerSettlement(binding.work.settle);
    let interrupted: string | undefined;
    const retiring = onProjectReplacing(() => { interrupted = binding.model.retirePlacements(); });
    const reportInterrupted = () => {
      if (interrupted) binding.notices.show({ kind: "refused", text: interrupted });
      interrupted = undefined;
    };
    const failed = onProjectReplaceFailed(reportInterrupted);
    const replaced = onProjectReplaced(() => {
      binding.model.stop();
      binding.model.clearSelection();
      setReveal(undefined);
      binding.notices.show(null);
      reportInterrupted();
    });
    return () => { binding.drag.cancel(); binding.model.stop(); unregister(); retiring(); replaced(); failed(); };
  }, [binding]);
  return useMemo(() => ({
    model: binding.model, question: binding.question, waiting, reveal, preview: binding.preview, focusBrowser,
    startDrag: binding.drag.start, cancelDrag: binding.drag.cancel, notices: binding.notices, unsettled: binding.work.unsettled,
  }), [binding, waiting, reveal]);
}

export type SoundPlacement = ReturnType<typeof useSoundPlacement>;
