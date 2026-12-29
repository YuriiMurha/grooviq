import { SYNTH_PRESETS } from "../api/notes";
import type { IconName } from "../kit/icons";
import { shortcutLabel } from "../project/shortcuts";
import { bindingFor, bindingIds, commands } from "./bindings";
import { projectItems, transportItems } from "./commands";

export interface Result {
  id: string;
  label: string;
  aliases: readonly string[];
  icon: IconName;
  place: string;
  shortcut?: string;
  disabled?: string;
  canReveal: boolean;
  target?: string;
}

export function catalogue(platform: string) {
  const results: Result[] = [];
  const top = "Top bar";
  const rack = "Channel rack, title line";
  const row = "Channel rack, selected row";
  const add = "Channel rack, Add channel";
  const patterns = "Top bar, Patterns";
  const settings = "Top bar, Sound output";
  const missingChannel = document.querySelector(".channel-row") ? "Select a channel first." : "Add a channel first.";
  const missingAdd = document.querySelector(".waiting-name")
    ? "Place the waiting sound or put it back first." : "Close notes to see Add channel.";
  function item(id: string, label: string, icon: IconName, place: string, aliases: readonly string[], shortcut?: string) {
    const binding = bindingFor(id);
    const missing = place === row ? missingChannel : missingAdd;
    results.push({ id, label: binding?.label ?? label, icon, place: binding?.place ?? place, aliases,
      shortcut: binding?.shortcut ?? shortcut, disabled: binding ? binding.disabled : missing, canReveal: !!binding?.anchor() });
  }
  for (const { action, label, icon, aliases } of projectItems) {
    item(action, label, icon, "Top bar, Project", aliases, action === "settings" ? undefined : shortcutLabel(action, platform));
  }
  item("undo", "Undo", "undo-2", "Bottom right", ["back"], shortcutLabel("undo", platform));
  item("redo", "Redo", "redo-2", "Bottom right", ["again"], shortcutLabel("redo", platform));
  item("play", "Play", "play", top, ["start"], "Space");
  item("stop", "Stop", "square", top, ["rewind"], "Space");
  item("record", "Record", "circle", top, ["rec"]);
  for (const { action, label, icon, aliases } of transportItems) item(action, label, icon, top, aliases);
  item("tempo", "Tempo", "metronome", top, ["bpm", "speed"]);
  item("beats", "Beats per bar", "music-2", top, ["time signature"]);
  item("unit", "Beat note value", "music-2", top, ["time signature"]);
  item("output", "Sound output", "headphones", top, ["speakers", "headphones"]);
  item("tone", "Test tone", "headphones", settings, ["check audio"]);
  item("appearance", "Appearance", "settings", settings, ["theme", "look"]);
  item("midi", "MIDI", "keyboard", settings, ["controller"]);
  item("log", "Audio log", "list-music", settings, ["errors"]);
  item("patterns", "Patterns", "list-music", top, ["switch"]);
  item("newPattern", "New pattern", "plus", patterns, ["add"]);
  item("duplicatePattern", "Duplicate pattern", "copy", patterns, ["copy"]);
  item("renamePattern", "Rename pattern", "pen-line", patterns, ["name"]);
  for (const id of bindingIds()) if (id.startsWith("pattern:")) item(id, "Pattern", "music-2", patterns, ["switch pattern"]);
  item("length", "Pattern length", "grid-2x2", rack, ["steps"]);
  item("swing", "Swing", "sliders-horizontal", rack, ["shuffle"]);
  item("playlist", "Playlist", "list-music", top, ["arrangement"], "F5");
  item("rack", "Channel rack", "grid-2x2", rack, ["steps"], "F6");
  item("notes", "Open notes", "piano", row, ["piano roll"], "F7");
  item("mixer", "Mixer", "sliders-vertical", top, ["tracks"], "F9");
  if (bindingFor("sounds")) item("sounds", "Search sounds", "search", "Sound browser", ["samples", "library"]);
  item("sound", "Open sound", "sliders-horizontal", row, ["instrument editor"]);
  item("mute", "Mute", "square", row, ["silence"]);
  item("solo", "Solo", "circle", row, ["isolate"]);
  item("volume", "Volume", "sliders-vertical", row, ["level"]);
  item("pan", "Pan", "sliders-horizontal", row, ["balance"]);
  item("route", "Mixer track", "sliders-vertical", row, ["route"]);
  item("add", "Add channel", "plus", "Channel rack, bottom", ["instrument"]);
  item("synth", "Add a synth", "piano", add, ["instrument", "preset"]);
  item("sample", "Sample…", "folder-open", add, ["import file"]);
  for (const preset of SYNTH_PRESETS) item("synth:" + preset, "Add " + preset, "piano", add, ["synth", "preset", "patch"]);
  for (const { id, label, icon, place, aliases = [], shortcut, disabled, target, anchor } of commands()) {
    results.push({ id, label, icon, place, aliases, shortcut, disabled, target, canReveal: !!anchor() });
  }
  return results;
}

export function suggestions() {
  return [bindingFor("sounds") ? "sounds" : "add", "synth", "notes", "tempo", "newPattern", "playlist", "export"];
}
