import type { PlaylistView } from "./geometry";
import type { GroupPreview } from "./groupGesture";
import type { RenderClip } from "./viewport";

type LabelInput = Readonly<{
  clips: readonly RenderClip[];
  preview: RenderClip | null;
  previewIndex: number;
  view: PlaylistView;
  groupPreview: GroupPreview | null;
  previewMembers: ReadonlySet<number>;
}>;

export function visibleClipLabels({ clips, preview, previewIndex, view, groupPreview, previewMembers }: LabelInput): RenderClip[] {
  const labels: RenderClip[] = [];
  const single = preview;
  const include = (clip: RenderClip, offset?: GroupPreview) => {
    if (labels.length >= 1024) return;
    const startTick = clip.startTick + (offset?.deltaTicks ?? 0);
    const trackIndex = clip.trackIndex + (offset?.deltaTracks ?? 0);
    const x = (startTick - view.scrollTick) * view.tickWidth;
    const y = (trackIndex - view.scrollTrack) * view.rowHeight + 18;
    if (x < view.width && x + Math.max(1, clip.lengthTicks * view.tickWidth) > 0 && y < view.height && y + 42 > 0) {
      labels.push(offset ? { ...clip, id: offset.kind === "copy" ? null : clip.id, startTick, trackIndex } : clip);
    }
  };
  for (let index = 0; index < clips.length && labels.length < 1024; index++) {
    const clip = clips[index];
    const offset = groupPreview?.kind === "move" && clip.id !== null && previewMembers.has(clip.id) ? groupPreview : undefined;
    include(index === previewIndex && single ? single : clip, offset);
  }
  if (single && previewIndex === -1) include(single);
  if (groupPreview?.kind === "copy" && labels.length < 1024) {
    for (const clip of clips) {
      if (clip.id !== null && previewMembers.has(clip.id)) include(clip, groupPreview);
      if (labels.length >= 1024) break;
    }
  }
  return labels;
}
