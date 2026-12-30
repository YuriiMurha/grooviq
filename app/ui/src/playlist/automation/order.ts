import type { ArrangementPage, ClipSummary } from "../../api/arrangement";
import { automationTargetKey } from "./target";

export type AutomationClip = ClipSummary & { content: Extract<ClipSummary["content"], { type: "automation" }> };
const isAutomation = (clip: ClipSummary): clip is AutomationClip => clip.content.type === "automation";
const key = (clip: AutomationClip) => automationTargetKey(clip.content.target);
const end = (clip: AutomationClip) => clip.startTick + clip.content.lengthTicks;
const audible = (clip: AutomationClip, muted: Set<number>) =>
  !clip.muted && !muted.has(clip.track) && clip.content.pointCount > 0;

export function automationOrder(page: Pick<ArrangementPage, "clips" | "tracks">, selection: readonly ClipSummary[]) {
  const selected = selection.filter(isAutomation);
  if (!selected.length) return null;
  const ids = selected.map(c => c.id);
  const layers = new Set(selected.map(c => c.content.priority));
  const muted = new Set(page.tracks.filter(t => t.mute).map(t => t.id));
  const peers = page.clips.filter(isAutomation).filter(c => audible(c, muted));
  let front = false, back = false;
  let status = "";
  if (selected.length === 1) {
    const clip = selected[0];
    let winner = clip;
    if (audible(clip, muted)) for (const other of peers) {
      if (key(clip) !== key(other) || end(clip) <= other.startTick || end(other) <= clip.startTick) continue;
      if (other.content.priority > winner.content.priority) winner = other;
      back ||= other.content.priority < clip.content.priority;
    }
    front = winner !== clip;
    status = front ? `Behind ${winner.name}` : back ? "In front" : "";
  } else {
    // A group only competes with layers outside the selection.
    const until = new Map<string, number[]>();
    for (const clip of peers.sort((a, b) => a.startTick - b.startTick)) {
      const target = key(clip);
      const ends = until.get(target) ?? [0, 0];
      const side = Number(layers.has(clip.content.priority));
      if (ends[1 - side] > clip.startTick) { front = back = true; break; }
      ends[side] = Math.max(ends[side], end(clip));
      until.set(target, ends);
    }
  }
  return { ids, front, back, status };
}

// Keep audio and pattern indices aligned with the native summaries. Within each
// track and target, use the same increasing order for painting and reverse hits.
export function automationPaintOrder(input: readonly ClipSummary[]) {
  const groups = new Map<string, { index: number; clip: AutomationClip }[]>();
  const ordered = input.map((clip, index) => {
    if (isAutomation(clip)) {
      const id = `${clip.track}:${key(clip)}`;
      const group = groups.get(id) ?? [];
      group.push({ index, clip });
      groups.set(id, group);
    }
    return clip;
  });
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Disjoint runs must keep their original slots relative to other clip kinds.
    group.sort((a, b) => a.clip.startTick - b.clip.startTick);
    for (let first = 0; first < group.length;) {
      let last = first + 1, until = end(group[first].clip);
      while (last < group.length && group[last].clip.startTick < until) {
        until = Math.max(until, end(group[last++].clip));
      }
      if (last > first + 1) {
        const run = group.slice(first, last);
        const slots = run.map(row => row.index).sort((a, b) => a - b);
        const sounding = (c: AutomationClip) => Number(!c.muted && c.content.pointCount > 0);
        run.sort(({ clip: a }, { clip: b }) => sounding(a) - sounding(b) || a.content.priority - b.content.priority);
        run.forEach(({ clip }, i) => { ordered[slots[i]] = clip; });
      }
      first = last;
    }
  }
  return ordered;
}
