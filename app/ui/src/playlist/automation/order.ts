import type { ClipSummary } from "../../api/arrangement";

export type AutomationClip = Omit<ClipSummary, "content"> & {
  content: Extract<ClipSummary["content"], { type: "automation" }>;
};

function targetKey(clip: AutomationClip): string {
  const target = clip.content.target;
  return target.type === "instrumentParam"
    ? `${target.type}:${target.channel}:${target.instrument}:${target.param}`
    : `${target.type}:${target.channel}`;
}

export function automationOverlaps(left: AutomationClip, right: AutomationClip): boolean {
  return targetKey(left) === targetKey(right)
    && left.startTick < right.startTick + right.content.lengthTicks
    && right.startTick < left.startTick + left.content.lengthTicks;
}

export function automationOrderState(clip: AutomationClip, peers: readonly AutomationClip[]): {
  status: string;
  canFront: boolean;
  canBack: boolean;
} {
  const overlaps = peers.filter(peer => peer.id !== clip.id && automationOverlaps(clip, peer));
  if (!overlaps.length) return { status: "", canFront: false, canBack: false };
  const highest = overlaps.reduce((winner, peer) => peer.content.priority > winner.content.priority ? peer : winner, clip);
  const lowest = overlaps.reduce((winner, peer) => peer.content.priority < winner.content.priority ? peer : winner, clip);
  return {
    status: highest.id === clip.id ? "In front" : `Behind ${highest.name}`,
    canFront: highest.id !== clip.id,
    canBack: lowest.id !== clip.id,
  };
}

export function orderAutomationClips(clips: readonly ClipSummary[], selected: ReadonlySet<number>, _front: boolean): number[] {
  return clips.filter(clip => selected.has(clip.id) && clip.content.type === "automation").map(clip => clip.id);
}
