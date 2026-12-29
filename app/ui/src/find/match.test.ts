import { expect, it } from "vitest";
import { indexCommands } from "./match";

const entries = [
  { id: "room", label: "Algorithmic Reverb", aliases: ["room"] },
  { id: "shimmer", label: "Shimmer Reverb", aliases: ["space"] },
  { id: "reverb", label: "Reverb", aliases: ["room"] },
  { id: "tempo", label: "Tempo", aliases: ["bpm", "speed"] },
  { id: "export", label: "Export WAV…" },
  { id: "undo", label: "Undo", disabled: "Recording…" },
  { id: "play", label: "Play" },
  { id: "playlist", label: "Playlist" },
  { id: "bass", label: "Add Sub Bass", aliases: ["synth", "preset"] },
  { id: "mixer", label: "Mixer" },
];
const search = indexCommands(entries, ["play", "undo", "tempo"]);
const ids = (query: string) => search(query).map(entry => entry.id);

it.each([
  ["bpm", ["tempo"]],
  ["wav", ["export"]],
  ["undo", ["undo"]],
  ["reverb", ["reverb", "room", "shimmer"]],
  ["pl", ["play", "playlist"]],
  ["mxr", ["mixer"]],
  ["synth bass", ["bass"]],
  [" BÁSS   Syn ", ["bass"]],
  ["synth shimmer", []],
  ["mrx", []],
] as const)("ranks %s", (query, expected) => {
  expect(ids(query)).toEqual(expected);
});

it("ranks the whole label, word, prefix, alias and ordered letters before breaking ties by table order", () => {
  const match = indexCommands([
    { label: "Swing", aliases: ["timing"] },
    { label: "Tap in my ear" },
    { label: "Timer" },
    { label: "Half-time" },
    { label: "Time" },
    { label: "Free time" },
  ].map(item => ({ ...item, id: item.label })), []);
  expect(match("time").map(item => item.label)).toEqual(["Time", "Half-time", "Free time", "Timer", "Tap in my ear"]);
  expect(match("tim").map(item => item.label)).toEqual(["Timer", "Half-time", "Time", "Free time", "Swing", "Tap in my ear"]);
  expect(match("half TIME")).toEqual(match("Half-time"));
});

it("ranks a multi-word query by its weakest match and returns a command only once", () => {
  const match = indexCommands([
    { id: "a", label: "Add channel", aliases: ["synth", "add synth"] },
    { id: "b", label: "Synth addition" },
    { id: "c", label: "Synth add" },
  ], []);
  expect(match("add synth").map(item => item.id)).toEqual(["c", "b", "a"]);
});

it("keeps unavailable results intact and in place, including in the curated empty state", () => {
  expect(ids("   ")).toEqual(["play", "undo", "tempo"]);
  expect(search("undo")[0]).toBe(entries[5]);
  expect(search("")[1]).toBe(entries[5]);
});

it("skips missing or repeated suggestions and caps only the empty list at seven", () => {
  const all = entries.map(item => ({ ...item, aliases: ["action"] }));
  const match = indexCommands(all, ["missing", "room", ...all.map(entry => entry.id)]);
  expect(match("")).toEqual(all.slice(0, 7));
  expect(match("act")).toEqual(all);
});

it("finds the Patterns list before commands that mention a pattern", () => {
  const match = indexCommands([
    { id: "pattern", label: "Play mode: Pattern" },
    { id: "patterns", label: "Patterns" },
    { id: "new", label: "New pattern" },
  ], []);
  expect(match("pattern").map(item => item.id)).toEqual(["patterns", "pattern", "new"]);
});
