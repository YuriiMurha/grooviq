import { expect, it } from "vitest";
import { audioClipName, detectDropPlatform, dropNotice } from "./media";

it.each([
  ["/qa/Break.Take.2.wav", "Break.Take.2"],
  ["C:\\QA\\Kick.WAV", "Kick"],
  ["\\\\box\\share\\Loop", "Loop"],
  ["/qa/.hidden", ".hidden"],
])("uses the basename of %s without its final extension", (path, name) => {
  expect(audioClipName(path)).toBe(name);
});

it.each([
  ["MacIntel", "macos"], ["macOS", "macos"], ["Win32", "windows"],
  ["Windows", "windows"], ["Linux x86_64", "linux"],
] as const)("detects the drop platform %s", (platform, expected) => {
  expect(detectDropPlatform(platform)).toBe(expected);
});

it.each([
  ["applied", 0, null],
  ["applied", 2, "imported-and-skipped"],
  ["refused", 0, null],
  ["refused", 1, "skipped-only"],
  ["unpublished", 1, "skipped-only"],
  ["blocked", 0, "retry"],
  ["stale", 3, "retry"],
  ["unsettled", 1, "retry"],
] as const)("a %s drop with %i skipped files gives notice %s", (status, skipped, notice) => {
  expect(dropNotice(status, skipped)).toBe(notice);
});
