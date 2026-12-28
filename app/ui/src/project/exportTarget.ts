import { arrangementView, type ArrangementPage } from "../api/arrangement";
import { patternList } from "../api/patterns";
import type { TimeSignature } from "../api/project";
import { audioDurationTicks } from "../playlist/audio/geometry";
import { readArrangement } from "../playlist/store";

type Extent = { ticks: number; bars: number; seconds: number };
export type ExportTarget = { generation: number } & (
  | { mode: "pattern"; id: number; name: string }
  | { mode: "song"; revision: number; bpm: number; extent: Extent }
);

/** As in compile_song.rs the horizon includes muted clips, and ignores the playback loop.
 * This is the timeline duration. An effect tail can extend the rendered file. */
export function songExtent(
  song: Pick<ArrangementPage, "clips" | "audioAssets">,
  bpm: number,
  signature: TimeSignature,
): Extent {
  const rates = new Map(song.audioAssets.map((asset) => [asset.id, asset.sourceRate]));
  let ticks = 0;
  for (const { startTick, content } of song.clips) {
    const length = content.type === "audio"
      ? audioDurationTicks(content.sourceEnd - content.sourceStart, rates.get(content.asset) ?? 0, bpm)
      : content.lengthTicks;
    ticks = Math.max(ticks, startTick + length);
  }
  return {
    ticks,
    bars: Math.ceil(ticks / (3840 / signature.unit * signature.beats)),
    seconds: ticks / 960 * 60 / bpm,
  };
}

export function sameTarget(a: ExportTarget, b: ExportTarget): boolean {
  if (a.generation !== b.generation) return false;
  if (a.mode === "pattern") return b.mode === "pattern" && a.id === b.id && a.name === b.name;
  return b.mode === "song" && a.revision === b.revision && a.bpm === b.bpm &&
    a.extent.bars === b.extent.bars && a.extent.ticks === b.extent.ticks;
}

export function exportLoops(target: ExportTarget, input: string): number {
  return target.mode === "song" ? 1 : Math.min(16, Math.max(1, Math.round(Number(input)) || 1));
}

export async function readExportTarget(current: () => boolean, previous?: ExportTarget): Promise<ExportTarget> {
  const [page, patterns] = await Promise.all([arrangementView(), patternList()]);
  const { generation, revision, playMode } = page;
  const { view } = patterns;
  if (!current() || generation !== patterns.generation || generation !== view.generation ||
    revision !== patterns.arrangementRevision || view.pattern.id !== patterns.selected) {
    throw new Error("The project changed while checking what to export.");
  }
  if (playMode === "pattern") {
    return { generation, mode: playMode, id: view.pattern.id, name: view.pattern.name };
  }
  if (playMode !== "song") throw new Error("Playback mode is unavailable.");
  if (page.songError) throw new Error(page.songError);
  const { bpm, timeSignature } = view;
  // A file picker can stay open for minutes. Check the stamp again, without paging a long
  // song a second time when the arrangement and tempo are unchanged.
  if (previous?.mode === "song" && previous.generation === generation &&
    previous.revision === revision && previous.bpm === bpm) {
    const bars = Math.ceil(previous.extent.ticks / (3840 / timeSignature.unit * timeSignature.beats));
    return { ...previous, extent: { ...previous.extent, bars } };
  }
  const song = await readArrangement((offset, limit) => offset === 0 ? Promise.resolve(page) : arrangementView(offset, limit), current);
  return { generation, mode: playMode, revision, bpm, extent: songExtent(song, bpm, timeSignature) };
}
