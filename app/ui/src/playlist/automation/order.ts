import type { ArrangementPage, ClipSummary } from "../../api/arrangement";
import { automationTargetKey } from "./target";

export type AutomationClip = ClipSummary & { content: Extract<ClipSummary["content"], { type: "automation" }> };
const isAutomation = (clip: ClipSummary): clip is AutomationClip => clip.content.type === "automation";
const key = (clip: AutomationClip) => automationTargetKey(clip.content.target);
const end = (clip: AutomationClip) => clip.startTick + clip.content.lengthTicks;
const audible = (clip: AutomationClip, muted: Set<number>) =>
  !clip.muted && !muted.has(clip.track) && clip.content.pointCount > 0;

// Sweep from low to high layers. Each side's Fenwick tree stores the furthest
// end among lower clips starting before a given tick. This avoids comparing
// every pair when thousands of clips all overlap.
function moves(clips: AutomationClip[], layers: Set<number>) {
  const starts = clips.map(c => c.startTick).sort((a, b) => a - b);
  const before = (tick: number) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] < tick) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const lower = [new Uint32Array(starts.length + 1), new Uint32Array(starts.length + 1)];
  let front = false, back = false;
  for (const clip of clips.sort((a, b) => a.content.priority - b.content.priority)) {
    const side = Number(layers.has(clip.content.priority));
    const stop = end(clip);
    for (let i = before(stop); i > 0; i -= i & -i) {
      if (lower[1 - side][i] <= clip.startTick) continue;
      if (side) back = true;
      else front = true;
      break;
    }
    if (front && back) break;
    for (let i = before(clip.startTick) + 1; i <= starts.length; i += i & -i) {
      lower[side][i] = Math.max(lower[side][i], stop);
    }
  }
  return { front, back };
}

export function automationOrder(page: Pick<ArrangementPage, "clips" | "tracks">, selection: readonly ClipSummary[]) {
  const selected = selection.filter(isAutomation);
  if (!selected.length) return null;
  const ids = selected.map(c => c.id);
  const layers = new Set(selected.map(c => c.content.priority));
  const targets = new Map<string, AutomationClip[]>();
  for (const clip of selected) targets.set(key(clip), []);
  for (const clip of page.clips) if (isAutomation(clip)) targets.get(key(clip))?.push(clip);

  let front = false, back = false;
  for (const clips of targets.values()) {
    const change = moves(clips, layers);
    front ||= change.front;
    back ||= change.back;
    if (front && back) break;
  }

  // Order applies to the whole layer, but the sentence describes only what
  // plays during the inspected fragment.
  let status = "";
  if (selected.length === 1) {
    const clip = selected[0];
    const muted = new Set(page.tracks.filter(t => t.mute).map(t => t.id));
    if (audible(clip, muted)) {
      let winner = clip;
      for (const other of targets.get(key(clip))!) {
        if (other.id === clip.id || end(clip) <= other.startTick || end(other) <= clip.startTick) continue;
        if (audible(other, muted) && other.content.priority > winner.content.priority) winner = other;
        status = winner === clip ? "In front" : `Behind ${winner.name}`;
      }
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
