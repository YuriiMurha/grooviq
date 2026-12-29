import { flushSync } from "react-dom";
import { TOOL_BUTTONS } from "../roll/tools";
import { isMac } from "../project/shortcuts";
import type { IconName } from "../kit/icons";
import type { WireNote } from "../api/notes";
import { bindingFor, type Command } from "./bindings";

export interface NoteSelection {
  notes: WireNote[];
  selected: number;
  ready: boolean;
  grid: number;
  keyboard: boolean;
  duplicate: () => void;
}

type Controls = NoteSelection & {
  commands: { label: string; icon: IconName; run: () => void; active?: boolean; disabled?: boolean }[];
  expanded: boolean;
  amounts: { timing: number; velocity: number; spread: number };
};

export function noteCommands(name: string | undefined, controls?: Controls, hasKey = false): Command[] {
  const rows: Command[] = [];
  const opener = bindingFor("notes");
  const closed = !name ? "Add a channel first." : !controls ? `Open the notes of ${name} first.` : undefined;
  const count = controls?.selected ?? 0;
  const selection = `${count} selected note${count === 1 ? "" : "s"}`;
  const open = () => opener?.run();
  const noteGrid = () => document.querySelector<HTMLElement>(".roll-wrap");
  function add(key: string, label: string, aliases: string[], disabled?: string, shortcut?: string, tool = false) {
    const id = "roll/" + key;
    const command = controls?.commands.find(item => item.label === key);
    const anchor = () => {
      if (!controls) return opener?.anchor() ?? null;
      if (key === "Duplicate") return noteGrid();
      if (key === "Maximize") return document.querySelector<HTMLElement>(".expand-notes");
      const label = key === "Key and scale" ? "Key" : key;
      const button = document.querySelector<HTMLElement>(`.roll-group:not([inert]) :is([aria-label="${label}"], [aria-label^="${label}:"])`);
      return button ?? document.querySelector<HTMLElement>(".more-note-tools:not([inert]) .more-note-button");
    };
    rows.push({ id, label, aliases, place: "Piano roll", icon: command?.icon ?? "piano", shortcut,
      locateOnly: !controls && ["Snap to scale", "Ghost notes", "Velocity"].includes(key),
      disabled: name ? disabled : closed, anchor, reveal: controls ? undefined : open,
      run: () => {
        if (!controls) {
          flushSync(open);
          const live = bindingFor(id);
          if (live && !live.reveal && !live.disabled) live.run();
        } else if (key === "Duplicate") controls.duplicate();
        else if (key === "Maximize") anchor()?.click();
        else { command?.run(); if (tool) noteGrid()?.focus({ preventScroll: true }); }
      } });
  }
  const action = (label: string) => controls?.commands.find(item => item.label === label);
  for (const t of TOOL_BUTTONS) add(t.label, t.label + " tool for notes", ["piano roll", t.tool === "delete" ? "eraser" : t.tool],
    action(t.label)?.active ? "This tool is on now." : undefined, controls?.keyboard ? undefined : t.key.slice(3), true);
  for (const [key, alias] of [["Snap", "grid"], ["Key and scale", "key"], ["Chord", "inversion"], ["Feel", "amounts"]]) {
    add(key, key, ["notes", alias]);
  }
  for (const key of ["Snap to scale", "Slide", "Ghost notes", "Velocity"]) {
    const command = action(key);
    const suffix = key === "Slide" && controls?.selected ? ` for ${selection}` : "";
    add(key, (command ? `Turn ${command.active ? "off" : "on"} ` : "") + key + suffix, ["notes"],
      command?.disabled || (!controls && key === "Snap to scale" && !hasKey) ? "Choose a key first." : key === "Slide" ? closed : undefined);
  }
  add("Maximize", controls?.expanded ? "Restore notes" : "Maximize notes", ["expand"]);
  add("Align notes with steps", "Align notes with steps", ["sync"], closed ?? (action("Align notes with steps")?.disabled ? "Notes already follow the steps." : undefined));
  const { notes = [], selected = 0, amounts, ready, grid } = controls ?? {};
  const scope = selected ? selection : name ? "all notes of " + name : "notes";
  const wait = closed ?? (!ready ? "Wait for notes to load." : !notes.length ? "Draw notes first." : undefined);
  const feel = "Set the amount in Feel first.";
  add("Quantize", "Quantize " + scope, ["timing"], wait ?? (grid && notes.every(n => n.tick % grid === 0) ? "Notes already match the grid." : undefined), "Alt+Q");
  add("Humanize", "Humanize " + scope, ["randomize"], wait ?? (!amounts?.timing && !amounts?.velocity ? feel : undefined));
  const starts = new Set<number>();
  const chord = notes.some(note => {
    if (starts.has(note.tick)) return true;
    starts.add(note.tick);
    return false;
  });
  for (const key of ["Strum up", "Strum down"]) add(key, key + " " + scope, ["spread"],
    wait ?? (!chord ? "Choose notes that start together." : !amounts?.spread ? feel : undefined));
  add("Duplicate", "Duplicate selected notes", ["copy"], wait ?? (!selected ? "Select notes first." : undefined),
    isMac(globalThis.navigator?.platform ?? "") ? "⌘B" : "Ctrl+B");
  return rows;
}
