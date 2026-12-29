import { useEffect, useLayoutEffect, useState } from "react";
import type { PlacementReply, PlacementRequest } from "../api/generated/contract";
import { invokeCommand } from "../api/ipc";
import { arrangementView } from "../api/arrangement";
import { projectView } from "../api/project";
import { readArrangement } from "../playlist/store";
import type { PlaylistModel } from "../playlist/usePlaylist";
import { invalidateRollHistory } from "../project/noteHistory";
import { registerSettlement, settleProjectEdits, TransitionWork } from "../project/pending";
import { isProjectReplacing, onProjectReplacing, onProjectReplaced, onProjectReplaceFailed } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import type { useSession } from "../project/useSession";
import { BrowserModel, soundName, type Sound } from "./browser";
import { soundDrag, type DragPreview } from "./soundDrag";
import { acceptedClipIds, clipPosition, publishInOrder, waitForDialog } from "./placementBinding";
import { placementHost } from "./host";
import { completionNotice, placementFlow, placementProblem, sameProject } from "./placementFlow";

type Session = ReturnType<typeof useSession>;
type Notice = { text: string; reveal?: number; token?: string; pending?: boolean };
type Binding = { session: Session; playlist: PlaylistModel };

function describeClip(destination: { track: number; startTick: number }, { session, playlist }: Binding) {
  const view = session.view;
  if (!view) return "";
  const { bar, beat, track } = clipPosition(destination.startTick, destination.track, playlist.state.snapshot?.tracks, view.timeSignature);
  return (track ? " to track " + track : "") + " at bar " + bar + ", beat " + beat;
}

function bind(
  latest: Binding, waiting: (sound: Sound | null) => void,
  preview: (preview: DragPreview | null) => void,
  show: (notice: Notice) => void, hide: (notice: Notice) => void,
) {
  const stamp = () => latest.session.context.stamp();
  const current = () => latest.session.latest.current.view && !isProjectReplacing() && !modalIsOpen() ? stamp() : null;
  const work = new TransitionWork();
  type Job = { destination: PlacementRequest["destination"]; ticket?: number; expires: number; clips?: number[] | null };
  let pending: Job | undefined;
  const flow = placementFlow<PlacementReply>({
    clear(ticket) {
      if (ticket === undefined || ticket === pending?.ticket) pending = undefined;
      return invokeCommand("library_clear_placement", { ticket });
    },
    async prepare(request) {
      const job: Job = { destination: request.destination, expires: 0 };
      pending = job;
      job.ticket = await invokeCommand("library_prepare_placement", { request });
      job.expires = performance.now() + 30_000;
      return job.ticket;
    },
    commit: ticket => invokeCommand("library_commit_placement", { ticket }),
  }, {
    // Only admission needs an open editor. Once accepted, a temporary
    // dialog does not mean the underlying project has been replaced.
    current: stamp, stamp,
    async settle() {
      const job = pending;
      if (!job) throw "cancelled";
      const origin = stamp();
      const valid = () => pending === job && sameProject(stamp(), origin);
      do {
        await waitForDialog(() => !!current(), valid, job.expires);
        if (!await settleProjectEdits(latest.playlist.settleMedia)) return false;
      } while (!current());
      return true;
    },
    async ordered(edit) {
      const job = pending;
      if (!job) throw "cancelled";
      const origin = stamp();
      const valid = () => pending === job && sameProject(stamp(), origin);
      await publishInOrder(latest.session.enqueueMutation, work, valid, () => !!current(), async () => {
        if (job.destination.kind === "clip") {
          // React may still show the previous edit. Certify the controller's
          // accepted pages against the current revision inside this lane.
          const version = await Promise.resolve(latest.playlist.historyStamp()).catch(() => null);
          const { snapshot, requiresRefresh } = latest.playlist.automationContext().state;
          job.clips = version && !requiresRefresh ? acceptedClipIds(snapshot, version, origin.generation) : null;
          if (!valid() || !current()) throw "unsettled";
        }
        await edit();
      });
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
      show({ text: "Checking whether the sound was added…", pending: true });
      const view = await projectView();
      if (!valid() || view.generation !== origin.generation) throw "cancelled";
      latest.session.adopt(view);
      if (!clip) return view.channels.map(channel => channel.id);
      const page = await readArrangement(arrangementView, valid);
      if (!valid() || page.generation !== origin.generation) throw "cancelled";
      // reload enqueues its own read, so this turn must not await it.
      void latest.playlist.reload();
      return page.clips.map(row => row.id);
    },
    async publish(reply, origin, late) {
      const view = reply.kind === "sampler" ? reply.view : await projectView().catch(() => null);
      if (!sameProject(stamp(), origin) || (view && view.generation !== origin.generation)) return;
      if (view) latest.session.adopt(view);
      else {
        // The clip receipt already proves success. Do not invite a second drop.
        void latest.playlist.reload();
      }
      const destination = pending?.destination;
      let message: string;
      if (reply.kind === "sampler") {
        const { view } = reply;
        const channel = view.channels.at(-1)!;
        message = "Added " + channel.name;
        if (reply.pattern && destination?.kind === "hit") {
          const { id, revision, name } = reply.pattern;
          invalidateRollHistory({ generation: origin.generation, patternId: id, revision });
          message += " at step " + (destination.step + 1);
          if (id !== view.pattern.id) message += " in " + name;
        }
        if (view.mixerFallback === channel.id) message += ". No free mixer track. Routed to Master";
      } else {
        message = "Added " + (model.placingName || "audio clip");
        if (destination?.kind === "clip") {
          message += describeClip(destination, latest);
        }
      }
      show({ text: completionNotice(message, late), token: reply.undo?.token,
        reveal: reply.kind === "sampler" ? reply.view.channels.at(-1)?.id : undefined });
    },
  });
  const host = placementHost({
    ...flow, current: stamp, waiting,
    report: text => show({ text }),
    progress: text => {
      const notice = { text, pending: true };
      show(notice);
      return () => hide(notice);
    },
  });
  const model = new BrowserModel({ ...host, current });
  const drag = soundDrag(model, () => latest.session.latest.current.view, preview);
  return { model, work, flow, latest, drag };
}

export function useSoundPlacement(session: Session, playlist: PlaylistModel) {
  const [waiting, setWaiting] = useState<Sound | null>(null);
  const [preview, setPreview] = useState<DragPreview | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [binding] = useState(() => bind({ session, playlist }, setWaiting, setPreview, setNotice,
    previous => setNotice(value => previous === value ? null : value)));
  useLayoutEffect(() => { Object.assign(binding.latest, { session, playlist }); }, [binding, session, playlist]);
  useEffect(() => {
    void binding.flow.start();
    const unregister = registerSettlement(binding.work.settle);
    let interrupted: string | undefined;
    const retiring = onProjectReplacing(() => { interrupted = binding.model.retirePlacements(); });
    const reportInterrupted = () => {
      if (interrupted) setNotice({ text: placementProblem("notAdded", interrupted).message });
      interrupted = undefined;
    };
    const failed = onProjectReplaceFailed(reportInterrupted);
    const replaced = onProjectReplaced(() => {
      binding.model.stop();
      binding.model.clearSelection();
      setNotice(null);
      reportInterrupted();
    });
    return () => { binding.drag.cancel(); unregister(); retiring(); replaced(); failed(); };
  }, [binding]);
  useEffect(() => {
    if (!notice || notice.pending) return;
    const id = setTimeout(() => setNotice(value => value === notice ? null : value), 5000);
    return () => clearTimeout(id);
  }, [notice]);
  const display: Notice | null = preview ? { text: preview.offTrack ? "Drop on a Playlist track." :
    "Add " + soundName(preview.sound.name) + (preview.clip ? describeClip(preview.clip, { session, playlist }) :
      preview.step !== undefined ? " at step " + (preview.step + 1) : " as a new channel") } : notice;
  return { model: binding.model, waiting, preview: preview?.clip || preview?.offTrack ? null : preview,
    startDrag: binding.drag.start, notice: display, unsettled: binding.work.unsettled,
    active: binding.flow.active, dismiss: () => setNotice(null) };
}

export type SoundPlacement = ReturnType<typeof useSoundPlacement>;
