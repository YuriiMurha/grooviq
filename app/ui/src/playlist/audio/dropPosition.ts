import { placementForSpan } from "../patternDrop";
import type { RenderClip } from "../viewport";
import { localPoint, MAX_SONG_TICKS, snapTick, tickAtX, type PlaylistView, type Point } from "../geometry";

export type DropPlatform = "macos" | "windows" | "linux";

export function dropClientPoint(position: Point, devicePixelRatio: number, platform: DropPlatform): Point {
  switch (platform) {
    case "macos":
      // wry-0.57.2/src/wkwebview/drag_drop.rs sends draggingLocation() in points with only Y
      // flipped. tauri-runtime-wry-2.12.3 wraps it as PhysicalPosition without scaling (#636).
      return position;
    case "linux":
      // Wry's WebKitGTK backend sends GTK logical coordinates.
      return position;
    case "windows":
      return { x: position.x / devicePixelRatio, y: position.y / devicePixelRatio };
  }
}

export function hitAudioDrop(
  client: Point,
  rect: Readonly<{ left: number; top: number; width: number; height: number }>,
  view: PlaylistView,
  tracks: readonly Readonly<{ id: number }>[],
  quantum: number,
): { track: number; startTick: number } | null {
  if (!(client.x >= rect.left && client.x - rect.left < rect.width &&
        client.y >= rect.top && client.y - rect.top < rect.height)) return null;

  const point = localPoint(client, rect, view);
  const track = tracks[Math.floor(point.y / view.rowHeight + view.scrollTrack)];
  const tick = tickAtX(point.x, view);
  if (!track || tick >= MAX_SONG_TICKS) return null;

  // Native import requires startTick < MAX_SONG_TICKS, including after rounding.
  const lastGridTick = Math.floor((MAX_SONG_TICKS - 1) / quantum) * quantum;
  return { track: track.id, startTick: snapTick(tick, quantum, 0, lastGridTick) };
}

// Finder has only a path. A browser summary has the unrounded decoded frame count
// divided by the source rate. As at publication, use the project's f32 tempo.
export function audioDropPreview(
  target: { track: number; startTick: number },
  tracks: readonly { id: number; color: number }[],
  lanes: readonly (readonly Pick<RenderClip, "startTick" | "lengthTicks">[])[],
  tickWidth: number, bpm: number, name = "", seconds?: number,
): { clip: RenderClip | null; reason?: "songEnd" | "trackLimit" } {
  const requested = tracks.findIndex(track => track.id === target.track);
  const { startTick } = target;
  if (requested < 0 || lanes.length !== tracks.length || startTick < 0 || startTick >= MAX_SONG_TICKS) return { clip: null };
  let trackIndex = requested;
  let lengthTicks = Math.min(2 / tickWidth, MAX_SONG_TICKS - startTick);
  if (seconds !== undefined) {
    lengthTicks = Math.ceil(seconds * Math.fround(bpm) * 16);
    if (!Number.isSafeInteger(lengthTicks) || lengthTicks <= 0) return { clip: null };
    if (startTick + lengthTicks > MAX_SONG_TICKS) return { clip: null, reason: "songEnd" };
    const placement = placementForSpan(requested, lanes, startTick, lengthTicks);
    if (placement.trackIndex === null) return { clip: null, reason: "trackLimit" };
    trackIndex = placement.trackIndex;
  }
  return { clip: { id: null, name, kind: "audio", trackIndex, startTick, lengthTicks, ink: tracks[trackIndex]?.color ?? 0, muted: false } };
}
