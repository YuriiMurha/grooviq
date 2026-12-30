import { useFindBindings } from "../find/bindings";
import { Icon } from "../kit/icons";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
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
import { RackMenu } from "./RackMenu";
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
  onNotes?: () => void;
  onMixer?: (channel: ChannelView, opener: HTMLElement) => void;
  onExpand?: () => void;
  onDuplicate: (trigger: HTMLElement | null) => void;
  /** Asks whether to remove the channel. */
  onRemove: () => void;
  onSwap?: () => void;
}

/** The note a synth channel's name plays while held (C4). */
const PREVIEW_KEY = 60;

/** One channel of the rack: mute, the name (press to hear it), volume, pan and solo. The steps
 * are drawn by the step grid beside the rows. Pressing a row selects it; Delete on a focused row
 * or its context menu asks to remove it. */
export function ChannelRow({ height, after, channel, emptySynth, onMix, onLiveMix, onError, selected, onSelect, onNotes, onMixer, onExpand, onDuplicate, onRemove, onSwap }: Props) {
  /** The preview sounding now (its press), while the name is held. */
  const previewing = useRef<{ press: Press; off: (press: number) => Promise<unknown> } | null>(null);
  const pointer = useRef<number | null>(null);
  const keyboard = useRef(false);
  const [menu, setMenu] = useState<{ x: number; y: number; swap?: () => void } | null>(null);
  const duplicateItem = useRef<HTMLButtonElement>(null);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const { id, name } = channel;
  const synth = channel.kind === "synth";
  const [start, middle, end] = useMemo(() => channelNameParts(name), [name]);
  const [mute, submitMute] = useSubmittedValue(channel.mute, mute => onMix({ mute }));
  const [solo, submitSolo] = useSubmittedValue(channel.solo, solo => onMix({ solo }));
  const route = channel.mixerNumber === undefined ? "Master" : `Mixer track ${channel.mixerNumber}`;
  const detail = channel.missing ? "Missing" : synth ? (channel.preset ?? "Modified") : (channel.sampleName ?? "No sample");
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
    route: { run: openMixer, anchor: mixer, label: `Mixer track of ${name}` },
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

  useEffect(() => {
    if (!menu) return;
    duplicateItem.current?.focus();
    const close = (e: Event) => {
      if (!(e.target instanceof Node && duplicateItem.current?.parentElement?.contains(e.target))) setMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (duplicateItem.current?.parentElement?.contains(e.target as Node)) return;
    menuTrigger.current = (e.target as Element).closest<HTMLElement>("button, [tabindex]") ??
      e.currentTarget.querySelector<HTMLElement>(".channel-name");
    onSelect();
    setMenu({ x: e.clientX, y: e.clientY, swap: onSwap });
  };
  const closeMenu = () => {
    setMenu(null);
    menuTrigger.current?.focus();
  };
  const menuKeys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.stopPropagation();
      e.preventDefault();
      closeMenu();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      const current = items.indexOf(e.target as HTMLButtonElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
        : (current + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    }
  };
  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (menu) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      menuTrigger.current = e.target as HTMLElement;
      const rect = menuTrigger.current.getBoundingClientRect();
      setMenu({ x: rect.left, y: rect.bottom, swap: onSwap });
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
          title={showDetail || (draw && detail !== name) ? `${name} · ${detail}` : name}
          aria-label={`${name} ${detail}`}
          onDoubleClick={onExpand}
          aria-current={selected ? "true" : undefined}
          aria-keyshortcuts="Shift+F10 ContextMenu"
          data-hint={channel.missing
            ? `${name} · Missing sample. Open the sampler to relink it.`
            : `${name} · Hold to preview. Release to stop. Shift+F10 opens the channel menu. Delete removes the channel.`}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onLostPointerCapture={onPointerEnd}
          onKeyDown={onKeyDown}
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
            aria-label={notesLabel} title={`${notesLabel} (F7)`} aria-expanded={after > 0}
            data-hint={notesHint} onClick={onNotes}>
            <Icon name="piano" />
            {draw && <span>Draw notes</span>}
          </button>
        )}
        <button type="button" className="instrument-button" aria-haspopup="dialog"
          aria-label={soundLabel} title={soundLabel}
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
          title={`Open ${route} for ${name}`} data-hint={`Open ${route} for ${name}. F9 returns here.`}
          onClick={event => onMixer(channel, event.currentTarget)}>
          {channel.mixerNumber ?? "Master"}
        </button>
      )}
      {menu && (
        <RackMenu kind="row" anchor={menu} label={`${name} channel`} onKeyDown={menuKeys}>
          <button
            ref={duplicateItem}
            type="button"
            role="menuitem"
            className="menu-item"
            data-hint="Copies the instrument and its mixer assignment without notes."
            onClick={() => {
              closeMenu();
              onDuplicate(menuTrigger.current);
            }}
          >
            Duplicate channel
          </button>
          {menu.swap && onSwap && (
            <button type="button" role="menuitem" className="menu-item" tabIndex={-1}
              data-hint={`Swap the sound of ${name}.`}
              onClick={() => { closeMenu(); menu.swap?.(); }}>Use waiting sound</button>
          )}
          {onNotes && (
            <button type="button" role="menuitem" className="menu-item" tabIndex={-1} data-hint={notesHint}
              onClick={() => { closeMenu(); onNotes(); }}>{after ? "Close notes" : "Open notes"}</button>
          )}
          <button type="button" role="menuitem" className="menu-item" tabIndex={-1} aria-haspopup="dialog"
            data-hint={soundHint} onClick={() => { closeMenu(); showSound(menuTrigger.current); }}>Open sound</button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            tabIndex={-1}
            data-hint={`Removes ${name} with its steps and notes. It asks first.`}
            onClick={() => {
              closeMenu();
              onRemove();
            }}
          >
            Remove channel…
          </button>
        </RackMenu>
      )}
    </div>
  );
}
