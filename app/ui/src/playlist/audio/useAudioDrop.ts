import { useLayoutEffect, useRef, useState } from "react";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { createDropLayout, registerPlaylistDrop } from "../../browser/soundDropTargets";
import type { ArrangementStamp } from "../../api/arrangement";
import { isProjectReplacing, projectGeneration } from "../../project/replacement";
import { modalIsOpen } from "../../project/shortcuts";
import { registerPlaylistFileDrop, useNativeFileDrop } from "../../rack/fileDrop";
import type { PlaylistView } from "../geometry";
import type { PlaylistSnapshot } from "../store";
import type { RenderClip } from "../viewport";
import { audioDropPreview, dropClientPoint, hitAudioDrop } from "./dropPosition";
import { audioClipName, detectDropPlatform, type AudioImportInput } from "./media";

type Options = {
  canvas: { readonly current: HTMLCanvasElement | null };
  snapshot: PlaylistSnapshot | null;
  view: PlaylistView;
  quantum: number;
  bpm: number;
  lanes: readonly (readonly RenderClip[])[];
  busy: boolean;
  showPreview: (clip: RenderClip | null) => void;
  placed: (stamp: ArrangementStamp, clip: number, requestedTrack: number) => void;
  report: (message: string) => void;
  commit: (stamp: ArrangementStamp, input: AudioImportInput, skipped: number) => void;
};

export function useAudioDrop(options: Options) {
  const latest = useRef(options);
  const drag = useRef<{ stamp: ArrangementStamp; replacements: number } | null>(null);
  useLayoutEffect(() => { latest.current = options; }, [options]);

  const [dropLayout] = useState(createDropLayout);
  useLayoutEffect(() => {
    function current() {
      const { canvas, snapshot, view, quantum, busy } = latest.current;
      const element = canvas.current;
      if (!element || !snapshot || busy || isProjectReplacing() || modalIsOpen()) return null;
      const rect = element.getBoundingClientRect();
      const layout = dropLayout(element, rect.left, rect.top, rect.width, rect.height, view.width, view.height,
        view.tickWidth, view.rowHeight, view.scrollTick, view.scrollTrack, quantum);
      return { element, rect, layout, snapshot, view, quantum };
    }
    return registerPlaylistDrop({
      hit(client) {
        const surface = current();
        if (!surface || !Number.isFinite(client.x) || !Number.isFinite(client.y) ||
            document.elementFromPoint(client.x, client.y) !== surface.element) return null;
        const { rect, layout, snapshot, view, quantum } = surface;
        const target = hitAudioDrop(client, rect, view, snapshot.tracks, quantum);
        if (!target) return null;
        const { generation, revision } = snapshot;
        return { layout, destination: { kind: "clip", stamp: { generation, revision }, ...target } };
      },
      preview(hit, name, seconds) {
        const { showPreview, lanes, bpm } = latest.current;
        const surface = hit && current();
        const preview = hit && surface && surface.layout === hit.layout &&
          surface.snapshot.generation === hit.destination.stamp.generation
          ? audioDropPreview(hit.destination, surface.snapshot.tracks, lanes, surface.view.tickWidth, bpm, name, seconds)
          : null;
        showPreview(preview?.clip ?? null);
        if (preview?.reason === "songEnd") return { reason: "The sound extends past the end of the Playlist. Drop it earlier." };
        if (preview?.reason === "trackLimit") return { reason: "The Playlist already has 256 tracks. Drop the sound on a free track or at a different time." };
        if (!surface || !preview?.clip) return;
        const row = preview.clip.trackIndex;
        const track = surface.snapshot.tracks[row];
        return { trackName: track ? track.name || `Track ${row + 1}` : `new Track ${row + 1}` };
      },
      generation: () => latest.current.snapshot?.generation,
      placed: (stamp, clip, requestedTrack) => latest.current.placed(stamp, clip, requestedTrack),
    });
  }, [dropLayout]);

  // Undefined gives the rack the drop. Null reserves a canvas drop while its snapshot loads.
  function destination(event: Exclude<DragDropEvent, { type: "leave" }>, modal: boolean) {
    const { canvas, snapshot, view, quantum } = latest.current;
    const element = canvas.current;
    if (!element) return undefined;
    const client = dropClientPoint(event.position, window.devicePixelRatio || 1, detectDropPlatform(navigator.platform));
    const onCanvas = modal ? document.elementsFromPoint(client.x, client.y).includes(element)
      : document.elementFromPoint(client.x, client.y) === element;
    if (!onCanvas) return undefined;
    if (!snapshot) return null;
    return hitAudioDrop(client, element.getBoundingClientRect(), view, snapshot.tracks, quantum) ?? undefined;
  }

  useLayoutEffect(() => registerPlaylistFileDrop(event => destination(event, false) !== undefined), []);
  useNativeFileDrop(event => {
    const { snapshot, view, busy, showPreview, report, commit } = latest.current;
    if (event.type === "leave") {
      drag.current = null;
      showPreview(null);
      return;
    }
    const replacing = isProjectReplacing();
    const modal = modalIsOpen();
    if (event.type === "enter") {
      drag.current = snapshot && !replacing && !modal
        ? { stamp: { generation: snapshot.generation, revision: snapshot.revision }, replacements: projectGeneration() }
        : null;
    }
    const captured = drag.current;
    if (event.type === "drop") drag.current = null;
    const target = destination(event, modal);
    if (!captured || !snapshot || busy || replacing || modal || !target ||
        captured.replacements !== projectGeneration() || captured.stamp.generation !== snapshot.generation ||
        captured.stamp.revision !== snapshot.revision) {
      showPreview(null);
      if (event.type === "drop" && target !== undefined && event.paths.length > 0) {
        report(modal ? "Close the dialog before dropping audio." : "The playlist couldn’t accept audio. Try dropping it again.");
      }
      return;
    }
    if (event.type === "drop") {
      showPreview(null);
      const path = event.paths[0];
      if (path) commit(captured.stamp, { ...target, name: audioClipName(path), path }, event.paths.length - 1);
      return;
    }
    showPreview(audioDropPreview(target, snapshot.tracks, latest.current.lanes, view.tickWidth, latest.current.bpm).clip);
  });
}
