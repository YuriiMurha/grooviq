import type { MenuEntry } from "../kit/Menu";
import type { MenuAction } from "../project/shortcuts";

export const projectItems = [
  { action: "new", icon: "file-plus", label: "New", aliases: ["blank project"], hint: "Starts an empty project. It asks first if this one has unsaved changes." },
  { action: "open", icon: "folder-open", label: "Open…", aliases: ["load project"], hint: "Opens a project file. It asks first if this one has unsaved changes." },
  { action: "save", icon: "save", label: "Save", aliases: ["write project"], hint: "Saves the project to its file. A new project asks where." },
  { action: "saveAs", icon: "save-all", label: "Save as…", aliases: ["copy project"], hint: "Saves the project to a new file." },
  { action: "export", icon: "upload", label: "Export WAV…", aliases: ["render", "bounce"], hint: "Writes the current pattern or whole song to a WAV file." },
  { action: "settings", icon: "settings", label: "Settings", aliases: ["preferences"], hint: "Choose an output, theme and MIDI devices." },
] as const satisfies readonly (MenuEntry<MenuAction | "settings"> & { aliases: readonly string[] })[];

export const transportItems = [
  { action: "pattern", icon: "music-2", label: "Pattern", aliases: ["playback mode", "loop"] },
  { action: "song", icon: "list-music", label: "Song", aliases: ["playback mode"] },
  { action: "metronome", icon: "metronome", label: "Metronome", aliases: ["click"] },
  { action: "keyboard", icon: "keyboard", label: "Typing keyboard", aliases: ["computer piano"] },
] as const;

export function transportResult(label: string, checked: MenuEntry<string>["checked"], reason?: string) {
  if (checked?.kind === "radio") {
    return { label: `Play mode: ${label}`, disabled: reason ?? (checked.value ? "This is the play mode now." : undefined) };
  }
  return { label: `Turn ${checked?.value ? "off" : "on"} the ${label.toLowerCase()}` };
}

export const modKeys = {
  new: "N", open: "O", save: "S", saveAs: "Shift+S", export: "R", undo: "Z", redo: "Shift+Z", find: "K",
} as const;
export type ModAction = keyof typeof modKeys;

export const modActions = new Map<string, ModAction>(Object.entries(modKeys).map(([id, key]) => [key, id as ModAction]));
export const recordKey = "R";
