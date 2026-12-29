import { useEffect, useLayoutEffect, useState } from "react";
import type { PlacementReply, PlacementRequest } from "../api/generated/contract";
import { invokeCommand } from "../api/ipc";
import { arrangementView } from "../api/arrangement";
import { projectView } from "../api/project";
import { readArrangement } from "../playlist/store";
import type { PlaylistModel } from "../playlist/usePlaylist";
import { invalidateRollHistory } from "../project/noteHistory";
import { registerSettlement, settleProjectEdits, TransitionWork } from "../project/pending";
import { isProjectReplacing, onProjectReplacing, onProjectReplaced } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import type { useSession } from "../project/useSession";
import { BrowserModel, soundName, type Sound } from "./browser";
import { soundDrag, type DragPreview } from "./soundDrag";
import { clipPosition, publishInOrder } from "./placementBinding";
import { placementHost } from "./host";
import { completionNotice, placementFlow, sameProject } from "./placementFlow";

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
  let target: PlacementRequest["destination"];
  const flow = placementFlow<PlacementReply>({
    clear: ticket => invokeCommand("library_clear_placement", { ticket }),
    prepare(request) {
      target = request.destination;
      return invokeCommand("library_prepare_placement", { request });
    },
    commit: ticket => invokeCommand("library_commit_placement", { ticket }),
  }, {
    current, stamp,
    settle: () => settleProjectEdits(latest.playlist.settleMedia),
    async ordered(edit) {
      const origin = stamp();
      await publishInOrder(latest.session.enqueueMutation, work, () => sameProject(stamp(), origin), () => !!current(), edit);
    },
    ids(clip) {
      if (!clip) return latest.session.latest.current.view?.channels.map(channel => channel.id) ?? null;
      const { snapshot, requiresRefresh } = latest.playlist.state;
      return snapshot?.generation === stamp().generation && !requiresRefresh ? snapshot.clips.map(row => row.id) : null;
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
      return page.clips.map(row => row.id);
    },
    async publish(reply, origin, late) {
      const view = reply.kind === "sampler" ? reply.view : await projectView();
      if (!sameProject(stamp(), origin) || view.generation !== origin.generation) return;
      latest.session.adopt(view);
      const destination = target;
      let message: string;
      if (reply.kind === "sampler") {
        const channel = view.channels.at(-1)!;
        message = "Added " + channel.name;
        if (reply.pattern && destination.kind === "hit") {
          const { id, revision, name } = reply.pattern;
          invalidateRollHistory({ generation: origin.generation, patternId: id, revision });
          message += " at step " + (destination.step + 1);
          if (id !== view.pattern.id) message += " in " + name;
        }
        if (view.mixerFallback === channel.id) message += ". No free mixer track. Routed to Master";
      } else {
        message = "Added " + (model.placingName || "audio clip");
        if (destination.kind === "clip") {
          message += describeClip(destination, latest);
        }
      }
      show({ text: completionNotice(message, late), token: reply.undo?.token,
        reveal: reply.kind === "sampler" ? view.channels.at(-1)?.id : undefined });
    },
  });
  const model = new BrowserModel(placementHost({
    ...flow, current, waiting,
    report: text => show({ text }),
    progress: text => {
      const notice = { text, pending: true };
      show(notice);
      return () => hide(notice);
    },
  }));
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
    const retiring = onProjectReplacing(() => binding.flow.cancelPlacement(true));
    const replaced = onProjectReplaced(() => {
      binding.model.stop();
      binding.model.clearSelection();
      setNotice(null);
    });
    return () => { binding.drag.cancel(); unregister(); retiring(); replaced(); };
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
