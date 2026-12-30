import type { DragDropEvent } from "@tauri-apps/api/webview";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { ChannelView, ProjectView } from "../api/project";
import { openDevice } from "../devices/windows";
import { dropClientPoint } from "../playlist/audio/dropPosition";
import { detectDropPlatform } from "../playlist/audio/media";
import { isProjectReplacing, onProjectReplacing } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import { sameSample, singleAudioFile } from "./audioFiles";

type PositionedDrop = Exclude<DragDropEvent, { type: "leave" }>;
type DropOwner = (event: PositionedDrop) => boolean;
let playlistOwnsDrop: DropOwner | undefined;

/** Both webview listeners receive the same event, regardless of which subscribed first. */
export function registerPlaylistFileDrop(owns: DropOwner): () => void {
  playlistOwnsDrop = owns;
  return () => { if (playlistOwnsDrop === owns) playlistOwnsDrop = undefined; };
}

export function useNativeFileDrop(handle: (event: DragDropEvent) => void) {
  const handler = useRef(handle);
  useLayoutEffect(() => { handler.current = handle; }, [handle]);
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let gone = false;
    try {
      getCurrentWebview()
        .onDragDropEvent(event => { if (!gone) handler.current(event.payload); })
        .then(
          stop => { if (gone) stop(); else unlisten = stop; },
          () => {},
        );
    } catch {
      /* not inside the Tauri shell (a plain browser) */
    }
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);
}

// The header overlay takes no space and never intercepts the underlying hit.
// Measure it even on the first move, before the next React render.
export function samplerDropTarget() {
  let label: HTMLElement | null = null;
  function clear() {
    label?.removeAttribute("data-drop");
    label = null;
  }
  function hit(element: Element | null, { x, y }: { x: number; y: number }) {
    const next = element?.closest(".rack")?.querySelector<HTMLElement>(".sampler-drop") ?? null;
    if (next !== label) { clear(); label = next; }
    if (!label) return null;
    const box = label.getBoundingClientRect();
    const over = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    const state = over ? "over" : "ready";
    if (label.dataset.drop !== state) label.dataset.drop = state;
    return over ? label : null;
  }
  return { hit, clear };
}

/** Wait for the accepted row to mount so closing its window restores focus to that row. */
export function useDroppedSampler(view: ProjectView | null) {
  const [pending, request] = useState<ChannelView>();
  const open = useEffectEvent((channel: ChannelView) => {
    if (channel.missing || !sameSample(channel, view) || isProjectReplacing() || modalIsOpen()) return;
    const row = document.querySelector<HTMLElement>(`.rack .channel-name[data-channel="${channel.id}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "nearest", inline: "nearest" });
    openDevice(channel.id, row);
  });
  useLayoutEffect(() => { if (pending) open(pending); }, [pending]);
  return request;
}

/** Files outside the playlist retain the rack's window-wide channel import. */
export function useFileDrop(onDrop: (paths: string[], open: boolean) => void, onHover: (over: boolean) => void) {
  const [target] = useState(samplerDropTarget);
  const drag = useRef<{ path?: string; cancelled: boolean } | null>(null);
  useEffect(() => {
    const cancel = () => {
      if (!drag.current) return;
      drag.current.cancelled = true;
      target.clear();
      onHover(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current || drag.current.cancelled) return;
      cancel();
      event.preventDefault();
      event.stopPropagation();
    };
    const off = onProjectReplacing(cancel);
    window.addEventListener("keydown", escape, true);
    return () => { off(); target.clear(); window.removeEventListener("keydown", escape, true); };
  }, [target, onHover]);
  useNativeFileDrop(event => {
    if (event.type === "enter") drag.current = { path: singleAudioFile(event.paths), cancelled: modalIsOpen() || isProjectReplacing() };
    const captured = drag.current;
    if (event.type === "leave" || event.type === "drop") drag.current = null;
    if (captured?.cancelled || modalIsOpen() || event.type === "leave" || playlistOwnsDrop?.(event)) {
      target.clear();
      onHover(false);
      return;
    }
    const point = captured?.path && event.position && dropClientPoint(event.position, window.devicePixelRatio || 1, detectDropPlatform(navigator.platform));
    const over = point && target.hit(document.elementFromPoint(point.x, point.y), point);
    if (!point || event.type === "drop") target.clear();
    onHover(event.type !== "drop");
    if (event.type === "drop") onDrop(event.paths, !!over && captured?.path === singleAudioFile(event.paths));
  });
}
