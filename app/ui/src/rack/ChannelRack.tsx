import { ErrorArea } from "../kit/ErrorArea";
import { swapTarget } from "../browser/placement";
import { WaitingRow, type RackSounds } from "../browser/WaitingRow";
import { Icon } from "../kit/icons";
import { ContextMenu, type MenuEntry } from "../kit/Menu";
import { openDevice } from "../devices/windows";
import { Slider } from "../kit/Slider";
import type { PatternStamp } from "../api/patterns";
import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type Ref, type RefObject } from "react";
import { flushSync } from "react-dom";
import { isCompactWindow } from "../layout/compactWindow";
import { sizeObserver } from "../layout/sizeObserver";
import { IPC_LIMITS, type PlayMode } from "../api/generated/contract";
import { channelAddSynth, onNotesChanged, patternNotes, type WireNote } from "../api/notes";
import { channelAdd, channelDuplicate, errorText, projectView, type ChannelView, type ProjectView } from "../api/project";
import { useSelection } from "../layout/selection";
import type { SongReader } from "../transport/songPlayhead";
import type { LiveFrame } from "../live/decode";
import { registerProjectDraft } from "../project/pending";
import { ConfirmDialog } from "../project/ConfirmDialog";
import { useProject, type ProjectStamp } from "../project/context";
import { AddChannelMenu } from "./AddChannelMenu";
import { addedChannel, loadSound, pickSounds, relinkChannel } from "./audioFiles";
import { ChannelRow } from "./ChannelRow";
import { rackMixPreview } from "./mixPreview";
import { useDroppedSampler, useFileDrop } from "./fileDrop";
import { EDGE, rackColumns, rackRows } from "./rackLayout";
import { emptySynth } from "./rollPreview";
import { PianoRoll } from "../roll/PianoRoll";
import { EditorResize } from "../layout/EditorResize";
import { InlineInstrument } from "./InlineInstrument";
import type { fitRowEditor } from "../layout/inlineRack";
import "./inlineNotes.css";
import type { GridRenderer } from "./palette";
import { StepGrid } from "./StepGrid";

const STEPS_MIN = 1;
const STEPS_MAX = IPC_LIMITS.maxSteps;
const Roll = memo(PianoRoll);

interface Props {
  sounds: RackSounds;
  latest: RefObject<LiveFrame | null>;
  resizeRef?: Ref<() => void>;
  /** The output's rate, for the latency shift of the playhead. */
  sampleRate: number;
  songReader?: SongReader;
  playMode: PlayMode | null;
  /** Shows a failure that is not a project edit (a preview, a file dialog). */
  onError?: (message: string) => void;
  /** Opens the piano roll on a channel (a click on a roll channel's preview). */
  onOpenRoll?: (channel: number) => void;
  onOpenMixer?: (channel: ChannelView, opener: HTMLElement) => void;
  onExpand?: (channel: number) => void;
  onAdded?: (channel: number, kind: "synth" | "sampler") => void;
  editor?: ReturnType<typeof fitRowEditor>;
  onPreviewHeight?: (value: number | null) => void;
  onCommitHeight?: (value: number) => void;
  focusNotes?: RefObject<(() => void) | null>;
  keyboard?: boolean;
  releaseKeys?: number;
  createRenderer?: (canvas: HTMLCanvasElement) => GridRenderer;
}

/** The pattern's notes, fetched again whenever the view's notes revision moves. The engine
 * announces notes changed elsewhere (recording) with `notes-changed`: the view is fetched then,
 * since roll channels may have changed too. */
function usePatternNotes(revision: number | undefined, onError: (message: string) => void): WireNote[] {
  const { run, view } = useProject();
  const patternId = view?.pattern.id;
  const generation = view?.generation;
  const [notes, setNotes] = useState<WireNote[]>([]);
  const report = useRef(onError);
  const shown = useRef(revision);
  useEffect(() => {
    report.current = onError;
    shown.current = revision;
  }, [onError, revision]);

  useEffect(() => {
    if (revision === undefined) return;
    let gone = false;
    patternNotes().then(
      (n) => {
        if (!gone) setNotes(n.notes);
      },
      (e: unknown) => report.current(errorText(e)),
    );
    return () => {
      gone = true;
    };
  }, [revision, patternId, generation]);

  useEffect(() => {
    // Outside the Tauri shell there is nothing to listen to. A revision the view already has
    // (an edit this UI made) needs no fetch.
    const listening = onNotesChanged((r) => {
      if (r !== shown.current) void run(projectView);
    }).catch(() => null);
    return () => {
      void listening.then((stop) => stop?.());
    };
  }, [run]);
  return notes;
}

/** The channel rack: a row per channel beside one step grid, then adding channels (button or
 * files dropped on the window), the pattern length and swing. */
export function ChannelRack({ sounds, latest, resizeRef, sampleRate, playMode, songReader, onError = () => {}, onOpenRoll = () => {},
  onExpand, onAdded, onOpenMixer, editor, focusNotes, keyboard, releaseKeys, onPreviewHeight, onCommitHeight, createRenderer }: Props) {
  const project = useProject();
  const { view, apply, runFor, stamp, enqueueMixPreview, acceptedView } = project;
  const openDropped = useDroppedSampler(view);
  const previews = useMemo(() => enqueueMixPreview ? rackMixPreview(enqueueMixPreview) : null, [enqueueMixPreview]);
  const { channel: selected, select } = useSelection();
  const [dropping, setDropping] = useState(false);
  const [removing, setRemoving] = useState<ChannelView | null>(null);
  const [menu, setMenu] = useState<{
    id: number; generation: number; order: number[]; trigger: HTMLElement;
    point?: { x: number; y: number }; waiting: RackSounds["waiting"];
  } | null>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const reveal = sounds.reveal;
  useLayoutEffect(() => {
    if (reveal !== undefined) rowsRef.current?.querySelector(`.channel-name[data-channel="${reveal}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [reveal]);
  const editorId = useId();
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const notes = usePatternNotes(view?.notesRevision, onError);
  const selectedRef = useRef(selected);
  const pendingCopy = useRef<{ generation: number; id: number; trigger: HTMLElement | null } | null>(null);

  useEffect(() => () => { selectedRef.current = null; }, []);
  useLayoutEffect(() => {
    selectedRef.current = selected;
    const copy = pendingCopy.current;
    if (!copy) return;
    pendingCopy.current = null;
    if (view?.generation !== copy.generation || selected !== copy.id) return;
    const index = view.channels.findIndex((channel) => channel.id === copy.id);
    const name = rowsRef.current?.querySelectorAll<HTMLButtonElement>(".channel-name")[index];
    // Reveal the selected copy once it mounts, without interrupting an edit started meanwhile.
    if (document.activeElement === copy.trigger || document.activeElement === document.body) {
      name?.focus({ preventScroll: true });
    }
    name?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, view]);

  // Both fresh additions append exactly one row. Only the successful command can
  // report a full Mixer, never a project refresh, duplicate, or history step.
  const addInstrument = useCallback(async (at: ProjectStamp, add: (generation: number) => Promise<ProjectView>) => {
    let channel: ChannelView | undefined;
    let fallback: number | undefined;
    const added = await runFor(at, async (generation) => {
      const before = acceptedView?.()?.channels.map(c => c.id);
      const reply = await add(generation);
      if (reply.generation === generation) channel = addedChannel(before, reply);
      fallback = reply.mixerFallback;
      return reply;
    });
    if (!added || !channel) return;
    if (fallback === channel.id) {
      onError(`All mixer tracks are in use. ${channel.name} plays straight to the Master.`);
    }
    return channel;
  }, [runFor, onError, acceptedView]);

  // Each file becomes a channel, in order, in the project shown when the files were dropped or
  // picked; one that cannot load shows the loader's sentence. Each file is checked at its turn:
  // after a New, Open or Restore (or while one is on its way) the rest are dropped.
  const addFiles = useCallback(
    async function addFiles(paths: string[] | null, at: ProjectStamp, open = false) {
      if (!paths) {
        try { paths = await pickSounds(); }
        catch (error) { onError(errorText(error)); return; }
      }
      for (const path of paths) {
        const made = await addInstrument(at, (g) => loadSound(path, () => channelAdd(path, g),
          { label: "Choose file…", current: () => stamp().replacements === at.replacements, command: () => void addFiles(null, at) }));
        if (made && stamp().replacements === at.replacements) {
          onAdded?.(made.id, "sampler");
          if (open) openDropped(made);
        }
      }
    },
    [addInstrument, onAdded, onError, stamp, openDropped],
  );
  useFileDrop((paths, open) => void addFiles(paths, stamp(), open), setDropping);

  const grid = useRef<HTMLDivElement>(null);
  const gridLeft = useRef(0);
  const [size, setSize] = useState({ width: 0, compact: false });
  const hasRows = Boolean(view?.channels.length);
  const measure = useCallback(() => {
    const element = grid.current;
    if (!element) return;
    const width = Math.max(0, element.clientWidth - 2 * EDGE);
    const compact = isCompactWindow(window.innerWidth);
    setSize(old => old.width === width && old.compact === compact ? old : { width, compact });
  }, []);
  useImperativeHandle(resizeRef, () => measure, [measure]);
  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = sizeObserver(() => flushSync(measure));
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasRows, measure]);
  const rowCount = view?.channels.length ?? 0;
  const steps = view?.pattern.steps ?? 0;
  const columns = useMemo(() => rackColumns(size.width, steps), [size.width, steps]);
  const layout = useMemo(() => ({
    ...(editor?.vertical ?? rackRows({ rowCount, rowSize: "full", compact: size.compact, openRow: null, openHeight: 0 })),
    ...columns,
  }), [columns, editor, rowCount, size.compact]);
  const claimEdits = useRef<(pressed?: HTMLElement) => void>(null);
  const axis = useMemo(() => ({ columns, scroller: grid, left: gridLeft, toolbar, claimEdits }), [columns, toolbar]);
  const noteCapture = {
    onFocusCapture: () => claimEdits.current?.(),
    onPointerDownCapture: (e: PointerEvent<HTMLElement>) => {
      // React sends toolbar presses through the panel across the portal. Keep
      // the listbox focused until its option receives the click.
      const boundary = toolbar?.contains(e.target as Node) ? toolbar : e.currentTarget;
      claimEdits.current?.(boundary);
    },
  };

  // Forget the opener even if Undo later restores exactly the same channel ids.
  if (menu && (menu.generation !== view?.generation || menu.order.length !== view.channels.length ||
    menu.order.some((id, i) => id !== view.channels[i].id) || menu.waiting !== sounds.waiting)) setMenu(null);
  if (!view) return null;
  const { channels, pattern } = view;
  const open = layout.open;
  const instrument = open ? channels[open.row] : null;

  const addSamples = () => void addFiles(null, stamp());
  // The new synth becomes the selected channel: the one the typing keyboard plays.
  const addSynth = (preset: string) => {
    const at = stamp();
    void addInstrument(at, (g) => channelAddSynth(preset, g)).then((made) => {
      if (made === undefined || at.replacements !== stamp().replacements) return;
      if (onAdded) onAdded(made.id, "synth");
      else select(made.id);
    });
  };

  const duplicate = (channel: number, trigger: HTMLElement | null) => {
    const at = stamp();
    let id: number | undefined;
    void runFor(at, async (generation) => {
      const result = await channelDuplicate(channel, generation);
      id = result.id;
      return result.view;
    }).then((added) => {
      if (!added || id === undefined || stamp().replacements !== at.replacements || selectedRef.current !== channel) return;
      // Another queued copy can finish before React commits the first selection.
      selectedRef.current = id;
      pendingCopy.current = { generation: at.generation, id, trigger };
      select(id);
    });
  };

  const remove = async (ch: ChannelView) => {
    setRemoving(null);
    const index = channels.findIndex((c) => c.id === ch.id);
    if (!(await apply({ kind: "removeChannel", channel: ch.id }))) return;
    // Keep the keyboard in the rack: the row that took its place, else the one above.
    const names = rowsRef.current?.querySelectorAll<HTMLElement>(".channel-name");
    if (names && names.length > 0) names[Math.min(index, names.length - 1)].focus();
  };

  let channelMenu = null;
  const ch = menu && channels.find(c => c.id === menu.id);
  if (menu && ch) {
    const { id, name } = ch;
    const expanded = instrument?.id === id;
    const swap = () => {
      const destination = swapTarget(ch);
      const project = sounds.model.host.current();
      if (destination && project?.generation === view.generation && menu.waiting && sounds.model.isSelected(menu.waiting)) {
        void sounds.model.place({ project, destination, sound: menu.waiting });
      }
    };
    const items: (MenuEntry<string> & { pick: () => void })[] = [
      { action: "copy", label: "Duplicate channel", icon: "copy",
        hint: "Copies the instrument and its mixer assignment without notes.", pick: () => duplicate(id, menu.trigger) },
      ...menu.waiting && ch.kind === "sampler" ? [{
        action: "swap", label: "Use waiting sound", icon: "music-2" as const, hint: `Swap the sound of ${name}.`, pick: swap,
      }] : [],
      { action: "notes", label: expanded ? "Close notes" : "Open notes", icon: "piano",
        hint: expanded ? "Close these notes. F6 returns to the rack." : `Open the notes for ${name}. F7 opens the selected channel.`,
        pick: () => onOpenRoll(id) },
      { action: "sound", label: "Open sound", icon: "sliders-horizontal", dialog: true,
        hint: `Open the ${ch.kind === "synth" ? "synth" : "sampler"} editor for ${name}.`, pick: () => openDevice(id, menu.trigger) },
      { action: "remove", label: "Remove channel…", icon: "x", dialog: true,
        hint: `Removes ${name} with its steps and notes. It asks first.`, pick: () => setRemoving(ch) },
    ];
    channelMenu = <ContextMenu key={id} label={`${name} channel`} button={menu.trigger} point={menu.point}
      items={items} onClose={() => setMenu(null)} onError={onError} />;
  }

  return (
    <section
      className={`rack${dropping ? " drop-over" : ""}`}
      data-density={editor?.rowSize}
      style={editor ? {
        "--lane-height": `${editor.velocity}px`, "--grip-height": `${editor.grip}px`,
        "--rack-title": `${editor.title}px`, "--rack-inset": `${editor.inset}px`,
        "--rack-grid-width": `${layout.viewportWidth}px`,
      } as CSSProperties : undefined}
      aria-label="Channel rack"
    >
      <header className="rack-head">
        <h2>Channel rack</h2>
        <PatternLength key={`${view.generation}:${pattern.id}`} steps={pattern.steps} onCommit={(steps, origin) => void apply({ kind: "setPatternLength", steps }, undefined, origin)} />
        <div className="rack-note-tools" hidden={!editor} ref={setToolbar} />
        {editor && instrument &&
          <button type="button" className="roll-tool expand-notes" aria-pressed={!editor.range} {...noteCapture}
            aria-label="Maximize notes" aria-controls={editorId}
            data-hint={editor.range ? "Give the notes all available space." : "Restore the previous height and Playlist."}
            onClick={() => onExpand?.(instrument.id)}>
            <Icon name={editor.range ? "maximize-2" : "minimize-2"} />
          </button>
        }
        <Swing key={`swing:${view.generation}:${pattern.id}`} swing={pattern.swing} onCommit={(swing, origin) => apply({ kind: "setSwing", swing }, undefined, origin)} />
        <span className="sampler-drop"><Icon name="sliders-horizontal" />Open in Sampler</span>
      </header>
      {channels.length > 0 && (
        <div className="rack-body">
          <div className="rack-rows" ref={rowsRef} style={{ height: layout.height }}
            data-master={onOpenMixer && channels.some(ch => ch.mixerTrack === undefined) || undefined}>
            {channels.map((ch, index) => (
              <ChannelRow
                height={layout.rows[index].height}
                after={layout.open?.row === index ? layout.open.height : 0}
                key={ch.id}
                channel={ch}
                emptySynth={emptySynth(ch, pattern.cells)}
                menuOpen={menu?.id === ch.id && menu.trigger.matches(".row-actions")}
                onMenu={(trigger, point) => {
                  if (!point && menu?.trigger === trigger) {
                    setMenu(null);
                    return;
                  }
                  select(ch.id);
                  setMenu({ id: ch.id, generation: view.generation, order: channels.map(c => c.id), trigger, point, waiting: sounds.waiting });
                }}
                onMix={(change) => apply({ kind: "changeChannelMix", channel: ch.id, change })}
                onLiveMix={(field, value) => previews?.update({ ...stamp(), generation: view.generation }, ch.id, field, value)}
                onError={onError}
                selected={ch.id === selected}
                onSelect={() => select(ch.id)}
                onFindFile={() => relinkChannel(ch, project, onError)}
                onNotes={() => onOpenRoll(ch.id)}
                onMixer={onOpenMixer}
                onExpand={() => onExpand?.(ch.id)}
                onRemove={() => setRemoving(ch)}
              />
            ))}
          </div>
          {channelMenu}
          <div className="rack-grid" ref={grid} onScroll={event => { gridLeft.current = event.currentTarget.scrollLeft; }}
            style={{ margin: -EDGE, flex: 1 }}>
            <StepGrid
              layout={layout}
              scroller={grid}
              channels={channels}
              pattern={pattern}
              bpm={view.bpm}
              latest={latest}
              sampleRate={sampleRate}
              playMode={playMode}
              songReader={songReader}
              notes={notes}
              onOpenRoll={onOpenRoll}
              createRenderer={createRenderer}
            />
          </div>
          {open && instrument && editor && (
            <section className="panel-roll inline-notes" id={editorId} aria-label="Piano roll" {...noteCapture}
              data-hint={`Notes for ${instrument.name}. F6 returns to the rack.`}
              style={{ top: editor.inset + open.top, height: open.height }}>
              <ErrorArea inline name="Notes" resetKey={`${view.generation}:${instrument.id}`}>
                <InlineInstrument key={`${view.generation}:${instrument.id}`} channel={instrument} onError={onError} />
                <Roll rack={axis} focusRef={focusNotes} channel={instrument.id}
                  songReader={playMode === "song" ? songReader : undefined} latest={latest}
                  sampleRate={sampleRate} keyboard={keyboard} onError={onError} releaseKeys={releaseKeys} />
                {editor.range && onPreviewHeight && onCommitHeight && (
                  <EditorResize controls={editorId} height={open.height} range={editor.range}
                    edge={open.top + open.height}
                    onPreview={onPreviewHeight} onCommit={onCommitHeight} />
                )}
              </ErrorArea>
            </section>
          )}
        </div>
      )}
      <WaitingRow sounds={sounds} rows={rowsRef} grid={grid} view={view}>
        {editor?.footer !== 0 && <AddChannelMenu onSample={addSamples} onSynth={addSynth} onError={onError} />}
      </WaitingRow>
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          message={`${removing.name} goes, with its steps and notes.`}
          onDismiss={() => setRemoving(null)}
          actions={[
            { label: "Cancel", hint: "Keeps the channel.", onSelect: () => setRemoving(null) },
            {
              label: "Remove", danger: true,
              hint: `Removes ${removing.name} from the project.`,
              primary: true,
              onSelect: () => void remove(removing),
            },
          ]}
        />
      )}
    </section>
  );
}

/** The pattern's length in steps: type it, Enter or leaving the field sets it (clamped), and
 * Enter leaves the field so Space is play/stop again. */
function PatternLength({ steps, onCommit }: { steps: number; onCommit: (steps: number, origin: PatternStamp) => void }) {
  const { view } = useProject();
  const origin = useRef<PatternStamp | null>(null);
  const capture = (): PatternStamp => ({ generation: view?.generation ?? 0, patternId: view?.pattern.id ?? 0, revision: view?.notesRevision ?? 1 });
  const [draft, setDraft] = useState<string | null>(null);
  const typed = useRef<string | null>(null);
  const update = (text: string | null) => { typed.current = text; setDraft(text); };
  const changed = () => {
    const text = typed.current?.trim();
    if (!text) return null;
    const n = Math.round(Number(text));
    if (!Number.isFinite(n)) return null;
    const next = Math.min(STEPS_MAX, Math.max(STEPS_MIN, n));
    return next === steps ? null : next;
  };
  const commit = () => {
    if (typed.current === null) return;
    const next = changed();
    update(null);
    if (next !== null && origin.current) onCommit(next, origin.current);
  };
  useLayoutEffect(() => registerProjectDraft(commit, () => changed() !== null));
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      commit();
      e.currentTarget.blur();
    } else if (e.key === "Escape") update(null);
  };
  return (
    <label className="meta-chip pattern-length" data-hint={`How many steps the pattern has, ${STEPS_MIN} to ${STEPS_MAX}. A step is a sixteenth.`}>
      <input
        type="number"
        min={STEPS_MIN}
        max={STEPS_MAX}
        aria-label="Pattern length"
        value={draft ?? String(steps)}
        onFocus={() => { origin.current = capture(); }}
        onChange={(e) => { origin.current ??= capture(); update(e.target.value); }}
        onKeyDown={onKeyDown}
        onBlur={commit}
      />
      <span>steps</span>
    </label>
  );
}

/** Swing, 0..100 %: moved locally while dragging, sent on release. */
function Swing({ swing, onCommit }: { swing: number; onCommit: (swing: number, origin: PatternStamp) => Promise<unknown> }) {
  const { view } = useProject();
  const origin = useRef<PatternStamp | null>(null);
  const capture = (): PatternStamp => ({ generation: view?.generation ?? 0, patternId: view?.pattern.id ?? 0, revision: view?.notesRevision ?? 1 });
  const percent = Math.round(swing * 100);
  // The value being moved, and the swing it started from: a new swing from the engine wins.
  const [moving, setMoving] = useState<{ value: number; from: number } | null>(null);
  const shown = moving && moving.from === percent ? moving.value : percent;
  const commit = () => {
    if (moving && moving.from === percent && moving.value !== percent) {
      // Shown until the edit settles, so the slider does not jump back for a round trip.
      const sent = moving;
      if (origin.current) void onCommit(moving.value / 100, origin.current).finally(() => setMoving((current) => current === sent ? null : current));
    } else {
      setMoving(null);
    }
  };
  return (
    <label className="swing" data-hint="Swing pushes every second sixteenth later, for a looser groove.">
      <span>Swing</span>
      <Slider
        min={0}
        max={100}
        step={1}
        aria-label="Swing"
        value={shown}
        onPointerDown={() => { origin.current = capture(); }}
        onKeyDown={() => { origin.current = capture(); }}
        onChange={(e) => { origin.current ??= capture(); setMoving({ value: Number(e.target.value), from: percent }); }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <span className="swing-value">{shown}%</span>
    </label>
  );
}
