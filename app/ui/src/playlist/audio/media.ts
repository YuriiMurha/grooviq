import type { ArrangementStamp } from "../../api/arrangement";
import { isMac } from "../../project/shortcuts";
import type { PlaylistResult, PlaylistSnapshot } from "../store";
import type { DropPlatform } from "./dropPosition";

export type AudioImportInput = Readonly<{ track: number; startTick: number; name: string; path: string }>;

export function detectDropPlatform(platform: string): DropPlatform {
  if (isMac(platform)) return "macos";
  return /^win/i.test(platform) ? "windows" : "linux";
}

export function audioClipName(path: string): string {
  const basename = path.split(/[/\\]/).at(-1) ?? "";
  const extension = basename.lastIndexOf(".");
  return extension > 0 ? basename.slice(0, extension) : basename || "Audio";
}

/** What to tell the user after a playlist drop settles. A refusal or an unconfirmed readback is
 * reported by the playlist alert, and native may still have applied the first file, so then the
 * notice only covers the files that were never tried. */
export type DropNotice = "imported-and-skipped" | "skipped-only" | "retry" | null;
export function dropNotice(status: PlaylistResult["status"], skipped: number): DropNotice {
  if (status === "blocked" || status === "stale" || status === "unsettled") return "retry";
  if (skipped <= 0) return null;
  return status === "applied" ? "imported-and-skipped" : "skipped-only";
}

// A refreshed snapshot can be a new object for the same published clip.
export function audioRevealKey(stamp: ArrangementStamp, clip: number) {
  return `${stamp.generation}/${stamp.revision}/${clip}`;
}

/** A warning alone never identifies a clip. Check the complete page again when it changes. */
export function missingClips(generation: number, assets: Set<number>, latest: () => PlaylistSnapshot | null) {
  let checked: PlaylistSnapshot | null = null;
  let found = false;
  return () => {
    const page = latest();
    if (!page || page.generation !== generation) return false;
    if (page !== checked) {
      checked = page;
      const ids = new Set(page.audioAssets.filter(a => a.missing && assets.has(a.id)).map(a => a.id));
      found = page.clips.some(c => c.content.type === "audio" && ids.has(c.content.asset));
    }
    return found;
  };
}
