import { useFindBindings } from "../find/bindings";
import { Icon } from "../kit/icons";
import { useEffect, useMemo, useRef, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { soundName } from "../browser/browser";
import { channelNoteOff, channelNoteOn, TYPING_VELOCITY } from "../api/notes";
import { channelPreviewOff, channelPreviewOn, errorText, type ChannelView } from "../api/project";
import { Press } from "../keyboard/press";
import { openDevice } from "../devices/windows";
import { isTypingTarget } from "../project/shortcuts";
import { Knob } from "./Knob";
import { channelNameParts } from "./channelName";
import type { RackField } from "./mixPreview";
import { useSubmittedValue } from "./useSubmittedValue";
import { formatPan, formatVolume } from "./mixFormat";

interface Mix {
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
}

interface Props {
  height: number;
  after: number;
  channel: ChannelView;
  emptySynth: boolean;
  /** Sends the channel's whole mix with these changes. */
  onMix: (change: Partial<Mix>) => Promise<unknown>;
  onLiveMix: (field: RackField, value: number | null) => void;
  onError: (message: string) => void;
  selected: boolean;
  onSelect: () => void;
  onFindFile: () => void;
  onNotes?: () => void;
  onMixer?: (channel: ChannelView, opener: HTMLElement) => void;
  onExpand?: () => void;
  onMenu: (trigger: HTMLElement, point?: { x: number; y: number }) => void;
  menuOpen: boolean;
  /** Asks whether to remove the channel. */
  onRemove: () => void;
}

/** The note a synth channel's name plays while held (C4). */
const PREVIEW_KEY = 60;

/** One channel of the rack: mute, the name (press to hear it), volume, pan and solo. The steps
 * are drawn by the step grid beside the rows. Pressing a row selects it; Delete on a focused row
 * or its context menu asks to remove it. */
export function ChannelRow({ height, after, channel, emptySynth, onMix, onLiveMix, onError, selected, onSelect, onFindFile, onNotes, onMixer, onExpand, onMenu, onRemove, menuOpen }: Props) {
  /** The preview sounding now (its press), while the name is held. */
  const previewing = useRef<{ press: Press; off: (press: number) => Promise<unknown> } | null>(null);
  const pointer = useRef<number | null>(null);
  const keyboard = useRef(false);
  const { id, name } = channel;
  const synth = channel.kind === "synth";
  const [start, middle, end] = useMemo(() => channelNameParts(name), [name]);
  const [mute, submitMute] = useSubmittedValue(channel.mute, mute => onMix({ mute }));
  const [solo, submitSolo] = useSubmittedValue(channel.solo, solo => onMix({ solo }));
  const route = channel.mixerNumber === undefined ? "Master" : `Mixer track ${channel.mixerNumber}`;
  const detail = channel.missing ? "Missing sound" : synth ? (channel.preset ?? "Modified") : (channel.sampleName ?? "No sample");
  const draw = emptySynth && !after;
  const showDetail = channel.missing || (!draw && detail !== name && (synth || soundName(detail) !== name));
  const notesLabel = `${draw ? "Draw notes" : "Notes"} for ${name}`;
  const soundLabel = `Edit the ${name} ${synth ? "synth" : "sampler"}`;
  const notesHint = after ? "Close these notes. F6 returns to the rack." : `Open the notes for ${name}. F7 opens the selected channel.`;
  const soundHint = synth
    ? `Opens the synth editor for ${name} with its presets and envelopes.`
    : `Opens the sampler editor for ${name} with its region, loop, pitch, envelopes and filter.`;
  const showSound = (opener: HTMLElement | null) => {
    // Selecting another row can move Notes. Place the window against the new row bounds.
    flushSync(onSelect);
    openDevice(id, opener);
  };

  const onRow = (selector: string) => () => document.querySelector<HTMLElement>(`.channel-row.selected ${selector}`);
  const volume = onRow(".knob");
  const pan = onRow(".knob + .knob");
  const sound = onRow(".instrument-button:not(.notes-button)");
  const mixer = onRow(height > 17 ? ".mixer-route" : ".channel-name");
  const openMixer = () => {
    const opener = mixer();
    if (opener) onMixer?.(channel, opener);
  };
  const toggleMute = () => submitMute(!mute);
  const toggleSolo = () => submitSolo(!solo);
  useFindBindings(selected ? {
    notes: { run: () => onNotes?.(), anchor: onRow(".notes-button"),
      label: `${after ? "Close" : "Open"} notes of ${name}` },
    sound: { run: () => showSound(sound()), anchor: sound, label: `Open sound of ${name}` },
    mute: { run: toggleMute, anchor: onRow(".mute-led"), label: `${mute ? "Unmute" : "Mute"} ${name}` },
    solo: { run: toggleSolo, anchor: onRow(".solo"), label: `${solo ? "Unsolo" : "Solo"} ${name}` },
    volume: { run: () => volume()?.focus(), anchor: volume, label: `Volume of ${name}` },
    pan: { run: () => pan()?.focus(), anchor: pan, label: `Pan of ${name}` },
    route: { channel, run: openMixer, anchor: mixer, label: `Mixer track of ${name}` },
  } : {});

  // A preview plays only while the person holds the name down: the sample, or the synth's C4.
  const preview = (on: boolean) => {
    const sounding = previewing.current;
    if ((sounding !== null) === on) return;
    if (on) {
      const sent = synth ? channelNoteOn(id, PREVIEW_KEY, TYPING_VELOCITY) : channelPreviewOn(id);
      previewing.current = {
        press: new Press(sent, (e: unknown) => onError(errorText(e))),
        off: (press) => synth ? channelNoteOff(id, PREVIEW_KEY, press) : channelPreviewOff(id, press),
      };
      return;
    }
    previewing.current = null;
    // Stopping names this preview's own press; best effort: the channel may just have gone.
    if (sounding) void sounding.press.release(sounding.off);
  };

  // A preview held while the row goes away (F6 hides the rack, the channel is removed) or the
  // window loses focus gets no keyup or pointerup: stop it then.
  const stopPreview = useRef(() => {});
  useEffect(() => {
    stopPreview.current = () => {
      keyboard.current = false;
      pointer.current = null;
      preview(false);
    };
  });
  useEffect(() => {
    const stop = () => stopPreview.current();
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      stop();
    };
  }, []);

  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const trigger = (e.target as Element).closest<HTMLElement>("button, [tabindex]") ??
      e.currentTarget.querySelector<HTMLElement>(".channel-name")!;
    onMenu(trigger, { x: e.clientX, y: e.clientY });
  };
  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      if (!e.repeat) onMenu(e.target as HTMLElement);
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && !e.repeat && !isTypingTarget(e.target)) {
      e.preventDefault();
      onRemove();
    }
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || e.ctrlKey || !e.isPrimary || pointer.current !== null) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      return; // Without capture, an outside release cannot be guaranteed.
    }
    pointer.current = e.pointerId;
    preview(true);
  };
  const onPointerEnd = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.pointerId !== pointer.current) return;
    pointer.current = null;
    if (!keyboard.current) preview(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) {
        keyboard.current = true;
        preview(true);
      }
    }
  };
  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter") {
      keyboard.current = false;
      if (pointer.current === null) preview(false);
    }
  };

  return (
    <div
      className={`channel-row${mute ? " muted" : ""}${selected ? " selected" : ""}`}
      role="group"
      aria-label={name}
      data-short={height <= 17 ? (height === 10 ? "hair" : "thin") : undefined}
      style={{
        "--ink": `var(--ink-${channel.color + 1})`, "--cell": `${Math.min(30, height)}px`,
        height, marginBottom: after,
      } as CSSProperties}
      onPointerDownCapture={(e) => {
        // These buttons select on activation. Moving Notes on press would move the target before release.
        if (e.button === 0 && !e.ctrlKey && !(e.target as Element).closest(".instrument-button, .mixer-route")) onSelect();
      }}
      onMouseDownCapture={(e) => {
        // Chromium can focus the name and move Notes under the pointer before
        // contextmenu. Let the menu select the row once it has its target.
        if (e.button === 2 || (e.button === 0 && e.ctrlKey)) e.preventDefault();
      }}
      onFocus={(event) => { if (!event.target.closest(".instrument-button, .mixer-route")) onSelect(); }}
      onKeyDown={onRowKeyDown}
      onContextMenu={onContextMenu}
    >
      <button
        type="button"
        className="mute-led"
        aria-label={`Mute ${name}`}
        aria-pressed={mute}
        data-hint={`Mutes ${name}. The light is on while it plays.`}
        onClick={toggleMute}
      />
      <div className="channel-plate">
        <button
          type="button"
          className="channel-name"
          data-channel={id}
          data-tooltip={channel.missing ? `Find file… · ${name}` : showDetail || (draw && detail !== name) ? `${name} · ${detail}` : name}
          aria-label={`${name} ${detail}${channel.missing ? " · Find file…" : ""}`}
          onClick={channel.missing ? onFindFile : undefined}
          onDoubleClick={channel.missing ? undefined : onExpand}
          aria-current={selected ? "true" : undefined}
          aria-keyshortcuts="Shift+F10 ContextMenu"
          data-hint={channel.missing
            ? `${name} · Missing sound. Choose Find file… to hear it again.`
            : `${name} · Hold to preview. Release to stop. Shift+F10 opens the channel menu. Delete removes the channel.`}
          onPointerDown={channel.missing ? undefined : onPointerDown}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onLostPointerCapture={onPointerEnd}
          onKeyDown={channel.missing ? undefined : onKeyDown}
          onKeyUp={onKeyUp}
          onBlur={(e) => {
            // Focus loss releases Enter, but WebKit may blur after pointerdown while
            // the captured pointer still holds this same press.
            keyboard.current = false;
            if (pointer.current !== null && e.currentTarget.hasPointerCapture(pointer.current)) return;
            pointer.current = null;
            preview(false);
          }}
        >
          <span className="channel-title" dir="auto">
            {start && <span className="channel-prefix"><span>{start}</span>{middle}</span>}
            {end && <span className="channel-ending">{end}</span>}
          </span>
          {channel.missing
            ? <span className="channel-sample channel-missing"><Icon name="triangle-alert" /><span>{detail}</span></span>
            : showDetail && <span className="channel-sample">{detail}</span>}
        </button>
        {onNotes && (
          <button type="button" className="instrument-button notes-button"
            aria-label={notesLabel} aria-keyshortcuts="F7" data-tooltip={`${notesLabel} (F7)`} aria-expanded={after > 0}
            data-hint={notesHint} onClick={onNotes}>
            <Icon name="piano" />
            {draw && <span>Draw notes</span>}
          </button>
        )}
        <button type="button" className="instrument-button" aria-haspopup="dialog"
          aria-label={soundLabel} data-tooltip={soundLabel}
          data-hint={soundHint} onClick={(e) => showSound(e.currentTarget)}>
          <svg viewBox="0 0 16 12" aria-hidden="true">
            <path d={synth ? "M1 6C3 0.5 5 0.5 7 6S11 11.5 13 6L15 3" : "M2 4.5V7.5M5 2V10M8 3.5V8.5M11 1V11M14 4.5V7.5"} />
          </svg>
        </button>
      </div>
      <Knob
        label={`${name} volume`}
        value={channel.volume}
        min={0}
        max={2}
        step={0.05}
        defaultValue={1}
        format={formatVolume}
        hint={`The volume of ${name}. Drag up or down, or use the arrow keys; double-click for 0 dB.`}
        onLive={value => onLiveMix("volume", value)}
        onCommit={(volume) => onMix({ volume })}
      />
      <Knob
        label={`${name} pan`}
        value={channel.pan}
        min={-1}
        max={1}
        step={0.05}
        defaultValue={0}
        format={formatPan}
        hint={`Where ${name} sits between left and right. Drag up or down, or use the arrow keys; double-click to centre it.`}
        onLive={value => onLiveMix("pan", value)}
        onCommit={(pan) => onMix({ pan })}
      />
      <button
        type="button"
        className="solo"
        aria-label={`Solo ${name}`}
        aria-pressed={solo}
        data-hint={`Solo: hear ${name} and the other soloed channels only.`}
        onClick={toggleSolo}
      >
        S
      </button>
      {onMixer && height > 17 && (
        <button type="button" className="mixer-route" aria-label={`Open ${route} for ${name}`}
          data-tooltip={`Open ${route} for ${name}`} data-hint={`Open ${route} for ${name}. F9 returns here.`}
          onClick={event => onMixer(channel, event.currentTarget)}>
          {channel.mixerNumber ?? "Master"}
        </button>
      )}
      {height > 17 && (
        <button type="button" className="instrument-button row-actions" aria-label={`Channel menu for ${name}`}
          aria-haspopup="menu" aria-keyshortcuts="Shift+F10" aria-expanded={menuOpen} data-tooltip="Channel menu (Shift+F10)"
          data-hint={`Duplicate, edit or remove ${name}.`} onClick={e => onMenu(e.currentTarget)}>
          <Icon name="ellipsis" />
        </button>
      )}
    </div>
  );
}
