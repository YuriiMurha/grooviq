import { useFindGroup } from "../find/bindings";
import { noteCommands, type NoteSelection } from "../find/notes";
import { Icon, type IconName } from "../kit/icons";
import { Menu, type MenuEntry } from "../kit/Menu";
import { Dialog } from "../kit/Dialog";
import { visibleTools } from "./toolCapacity";
import { flushSync } from "react-dom";
import { ListPicker } from "../layout/ListPicker";
import { Knob } from "../devices/controls/Knob";
import { feelAnchor, useFeelPopover } from "./useFeelPopover";
import "./feelPopover.css";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AMOUNT_RANGES, type TransformAmount } from "./transformAmounts";
import type { useTransformAmounts } from "./useTransformAmounts";
import type { ProjectKey } from "../api/project";
import { CHORDS, CHORD_LABELS } from "./chords";
import { NOTE_NAMES, SCALES, scaleLabel } from "./scales";
import { GRIDS } from "./snap";
import { TOOL_BUTTONS, type Tool } from "./tools";

const GRID_OPTIONS = GRIDS.map(({ name }, index) => ({ id: String(index), name }));
const KEY_OPTIONS = [{ id: "", name: "None" }, ...NOTE_NAMES.map((name, root) => ({ id: String(root), name }))];
const SCALE_OPTIONS = Object.keys(SCALES).map((id) => ({ id, name: scaleLabel(id) }));
const CHORD_OPTIONS = [{ id: "", name: "No chord" }, ...Object.keys(CHORDS).map((id) => ({ id, name: CHORD_LABELS[id] ?? id }))];
const INVERSION_OPTIONS = ["Root position", "1st inversion", "2nd inversion", "3rd inversion"]
  .map((name, index) => ({ id: String(index), name }));

const modeIcons: Record<Tool, IconName> = {
  draw: "pen-line", paint: "paintbrush", select: "mouse-pointer-2", slice: "scissors", delete: "eraser",
};

type Command = MenuEntry<string> & { run: () => void; active?: boolean };
type Group = { id: string; controls: ReactNode; commands: Command[]; changesDraw?: boolean };

interface Props {
  icons?: boolean;
  channelName?: string;
  noteSelection: () => NoteSelection;
  onAlign?: () => void;
  aligned?: boolean;
  amounts: ReturnType<typeof useTransformAmounts>;
  tool: Tool;
  onTool: (tool: Tool) => void;
  gridIndex: number;
  onGrid: (index: number) => void;
  /** The project's key; `null` for none. */
  projectKey: ProjectKey | null;
  onKey: (key: ProjectKey | null) => void;
  snapScale: boolean;
  onSnapScale: (on: boolean) => void;
  slide: boolean;
  onSlide: (on: boolean) => void;
  ghosts: boolean;
  onGhosts: (on: boolean) => void;
  lane: boolean;
  onLane: (on: boolean) => void;
  /** The chord a click stamps, or `""` for single notes. */
  chord: string;
  onChord: (chord: string) => void;
  inversion: number;
  onInversion: (inversion: number) => void;
  onQuantize: () => void;
  onStrum: (direction: "up" | "down") => void;
  onHumanize: () => void;
}

/** The piano roll's controls: tools, snap grid, key and scale, slide, ghosts, velocity lane,
 * chord stamps and the whole-selection operations. */
export function RollToolbar(p: Props) {
  const { projectKey } = p;
  const feel = useRef<HTMLDetailsElement>(null);
  const cancelAmounts = p.amounts.cancel;
  const feelPanel = useRef<HTMLDivElement>(null);
  const { synchronize } = useFeelPopover({ detailsRef: feel, panelRef: feelPanel, cancelAmounts });
  useEffect(() => {
    const close = (returnFocus: boolean) => {
      if (!feel.current?.open) return;
      cancelAmounts();
      feel.current.open = false;
      if (returnFocus) feelAnchor(feel.current)?.focus();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && feel.current?.open) { e.preventDefault(); close(true); }
    };
    const pointer = (e: PointerEvent) => {
      if (e.target instanceof Node && !feel.current?.contains(e.target)) close(false);
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", pointer, true);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, [cancelAmounts]);
  const [detail, setDetail] = useState<"Snap" | "Key and scale" | "Chord" | "Feel" | null>(null);
  const closeDetail = () => { if (detail === "Feel") cancelAmounts(); setDetail(null); };
  const button = ({ label, icon, run, hint, active, disabled }: Command) => (
    <button key={label} type="button" className={active === undefined ? "roll-tool command" : "roll-tool"}
      aria-label={label} title={label} aria-pressed={active} disabled={disabled} data-hint={hint} onClick={run}>
      {p.icons ? <Icon name={icon} /> : label}
    </button>
  );
  const action = (label: string, icon: IconName, hint: string, run: () => void, active?: boolean, disabled?: boolean): Command =>
    ({ action: label, label, icon, hint, active, disabled, run });
  const control = (command: Command, changesDraw = false): Group =>
    ({ id: command.action, controls: button(command), commands: [command], changesDraw });

  const snap = (
    <div className="roll-snap" data-hint="The grid notes snap to when they are drawn, moved, resized or sliced.">
      <span>Snap</span>
      <ListPicker label="Snap" options={GRID_OPTIONS} value={String(p.gridIndex)} placeholder="" onCommit={(id) => p.onGrid(Number(id))} />
    </div>
  );
  const scaleLock = action("Snap to scale", "magnet", "Keep notes in the project scale.", () => p.onSnapScale(!p.snapScale), p.snapScale, !projectKey);
  const key = <>
    <div className="roll-snap" data-hint="The project's key: rows outside its scale are dimmed.">
      <span>Key</span>
      <ListPicker label="Key" options={KEY_OPTIONS} value={projectKey ? String(projectKey.root) : ""} placeholder="None"
        onCommit={(id) => p.onKey(id === "" ? null : { root: Number(id), scale: projectKey?.scale ?? "major" })} />
    </div>
    <div className="roll-snap" data-hint="The scale of the project's key.">
      <ListPicker label="Scale" options={SCALE_OPTIONS} value={projectKey?.scale ?? "major"} placeholder="Major"
        disabled={!projectKey} reason="Choose a key first."
        onCommit={(scale) => { if (projectKey) p.onKey({ root: projectKey.root, scale }); }} />
    </div>
    {button(scaleLock)}
  </>;
  const chord = <>
    <div className="roll-snap" data-hint="Stamp a chord instead of a single note when you draw.">
      <ListPicker label="Chord" options={CHORD_OPTIONS} value={p.chord} placeholder="No chord" onCommit={p.onChord} />
    </div>
    <div className="roll-snap" data-hint="Which inversion of the chord is stamped.">
      <ListPicker label="Inversion" options={INVERSION_OPTIONS} value={String(p.inversion)} placeholder="Root position"
        disabled={!p.chord} reason="Choose a chord first." onCommit={(id) => p.onInversion(Number(id))} />
    </div>
  </>;
  const amounts = <div className="amount-knobs">
    {([["spread", "Strum spread"], ["timing", "Humanize timing"], ["velocity", "Humanize velocity"]] as [TransformAmount, string][]).map(([id, label]) => (
      <Knob key={id} id={id} param={AMOUNT_RANGES[id]} value={p.amounts.values[id]}
        control={p.amounts.control(id)} label={label} name={label} size={36}
        format={v => v === 0 ? "Off" : `${Math.round(v / AMOUNT_RANGES[id].max * 100)}%`}
        does="Adjust the feel of the next operation from low to high." />
    ))}
  </div>;
  const feelControl = (
    <details ref={feel} className="roll-feel" onToggle={() => { if (!feel.current?.open) cancelAmounts(); synchronize(); }}>
      <summary className="roll-tool" aria-label="Feel" title="Feel" data-hint="Set the strum and humanize amounts.">
        {p.icons ? <Icon name="sliders-horizontal" /> : "Feel"}
      </summary>
      <div ref={feelPanel} className="roll-feel-panel" role="group" aria-label="Transform amounts">{amounts}</div>
    </details>
  );
  const modes = TOOL_BUTTONS.map(t => action(t.label, modeIcons[t.tool], t.hint, () => p.onTool(t.tool), p.tool === t.tool));
  if (p.onAlign) modes.push(action("Align notes with steps", "align-horizontal-space-between",
    "Match notes to the step grid and follow its scroll position.", p.onAlign, undefined, p.aligned));
  const strum = [
    action("Strum up", "arrow-up-narrow-wide", "Spread each chord from lowest note to highest.", () => p.onStrum("up")),
    action("Strum down", "arrow-down-wide-narrow", "Spread each chord from highest note to lowest.", () => p.onStrum("down")),
  ];
  const groups: Group[] = [
    { id: "modes", changesDraw: p.tool !== "draw", controls: modes.map(button), commands: modes },
    { id: "snap", controls: snap, commands: [action("Snap", "magnet", "Set the snap grid.", () => setDetail("Snap"))] },
    control(action("Slide", "move-up-right", "Glide into the next note. Also marks the selected notes.", () => p.onSlide(!p.slide), p.slide), true),
    control(action("Ghost notes", "ghost", "Show other channels’ notes faintly behind this channel.", () => p.onGhosts(!p.ghosts), p.ghosts)),
    control(action("Velocity", "chart-no-axes-column", "Show the velocity lane below the notes.", () => p.onLane(!p.lane), p.lane)),
    control(action("Quantize", "grid-2x2", "Move note starts onto the snap grid (Alt+Q).", p.onQuantize)),
    { id: "key", changesDraw: true, controls: key, commands: [action("Key and scale", "magnet", "Set the key and scale and control scale lock.",
      () => setDetail("Key and scale"), !!projectKey && p.snapScale)] },
    { id: "chord", changesDraw: true, controls: chord, commands: [action("Chord", "piano", "Set the chord and inversion.",
      () => setDetail("Chord"), !!p.chord)] },
    { id: "strum", controls: strum.map(button), commands: strum },
    control(action("Humanize", "dices", "Vary the timing and velocity of the selected notes.", p.onHumanize)),
    { id: "feel", controls: feelControl, commands: [action("Feel", "sliders-horizontal", "Adjust strum and humanize amounts.",
      () => setDetail("Feel"))] },
  ];

  useFindGroup("roll", () => noteCommands(p.channelName, {
    ...p.noteSelection(), expanded: document.querySelector(".expand-notes")?.getAttribute("aria-pressed") === "true",
    commands: [...groups.flatMap(group => group.commands), scaleLock], amounts: p.amounts.values,
  }));
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(p.icons ? 0 : Infinity);
  useLayoutEffect(() => {
    const bar = root.current;
    if (!p.icons || !bar) return;
    const tools = Array.from(bar.querySelectorAll<HTMLElement>(":scope > .roll-group"));
    const more = bar.querySelector<HTMLElement>(".more-note-tools")!;
    let last = Infinity;
    const measure = (beforePaint: boolean) => {
      const gap = parseFloat(getComputedStyle(bar).columnGap);
      const widths = tools.map(el => el.getBoundingClientRect().width);
      const count = visibleTools(bar.clientWidth, widths, gap, more.getBoundingClientRect().width);
      const offset = widths.slice(0, count).reduce((sum, width) => sum + width + gap, 0);
      more.style.setProperty("--more-offset", `${offset}px`);
      if (count === last) return;
      last = count;
      const active = document.activeElement;
      const moving = !feelPanel.current?.contains(active) && tools.slice(count).some(el => el.contains(active));
      const closeMore = count === tools.length && more.contains(active);
      if (beforePaint) flushSync(() => setVisible(count));
      else setVisible(count);
      if (moving) more.querySelector("button")?.focus({ preventScroll: true });
      else if (closeMore) tools[0].querySelector("button")?.focus({ preventScroll: true });
    };
    measure(false);
    const observer = new ResizeObserver(() => measure(true));
    for (const el of [bar, ...tools, more]) observer.observe(el);
    return () => observer.disconnect();
  }, [p.icons]);
  const overflow = groups.slice(visible);
  const hidden = overflow.flatMap(group => group.commands);
  const active = overflow.filter(group => group.changesDraw).flatMap(group => group.commands)
    .filter(item => item.active).map(item => item.label);
  const moreTitle = active.length ? "More note tools. Active: " + active.join(", ") : "More note tools";
  return (
    <div ref={root} className="roll-tools" role="toolbar" aria-label="Piano roll tools">
      {groups.map(({ id, controls }, i) => (
        <div key={id} className={id === "modes" ? "roll-group mode-tools" : "roll-group"}
          data-feel-overflow={(id === "feel" && i >= visible) || undefined}
          inert={id !== "feel" && i >= visible}>{controls}</div>
      ))}
      {p.icons && <div className="more-note-tools" inert={!hidden.length}>
        <Menu key={String(hidden.length > 0)} label="More note tools" triggerClass="roll-tool more-note-button" title={moreTitle} hint={moreTitle}
          items={hidden.map(item => ({ ...item, shortcut: item.active ? "On" : undefined }))}
          onAction={id => hidden.find(item => item.action === id)?.run()}>
          <Icon name="ellipsis" /><span>More</span>
          {active.length > 0 && <span className="visually-hidden">Active: {active.join(", ")}</span>}
        </Menu>
      </div>}
      {detail && <Dialog title={detail} onDismiss={closeDetail}>
        <div className="note-tool-detail">
          {detail === "Snap" ? snap : detail === "Key and scale" ? key : detail === "Chord" ? chord : amounts}
        </div>
        <div className="modal-actions"><button type="button" className="btn" onClick={closeDetail}>Done</button></div>
      </Dialog>}
    </div>
  );
}
