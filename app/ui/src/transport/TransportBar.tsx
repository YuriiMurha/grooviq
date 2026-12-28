import type { ReactNode, RefObject } from "react";
import type { ProjectView } from "../api/project";
import { ListPicker } from "../layout/ListPicker";
import type { LiveFrame } from "../live/decode";
import { BpmField } from "./BpmField";
import { PositionReadout as Digits } from "./PositionReadout";
import { PositionReadout as Text } from "./UncontainedPosition";
import { PositionReadout as Shifted } from "./ShiftedPosition";
import { PositionReadout as Short } from "./ShortPosition";
const PositionReadout = location.search.includes("base") ? Text :
  (window as any).mutant === "shifted" ? Shifted : (window as any).mutant === "short" ? Short : Digits;

const UNITS = [2, 4, 8, 16];
const BEATS_MAX = 16;
const signatureOption = (value: number) => ({ id: String(value), name: String(value) });

interface Props {
  view: ProjectView;
  playing: boolean;
  latest: RefObject<LiveFrame | null>;
  positionChangedRef: RefObject<(() => void) | null>;
  sampleRate: number;
  playMode: "pattern" | "song" | null;
  onPlay: () => void;
  onStop: () => void;
  onTempo: (bpm: number) => Promise<boolean>;
  onSignature: (beats: number, unit: number) => void;
  /** More buttons after play and stop (record, metronome, the typing keyboard). */
  extra?: ReactNode;
  modeControls?: ReactNode;
}

/** Play and stop, the tempo with its time signature under it, and the position. */
export function TransportBar({ view, playing, latest, positionChangedRef, sampleRate, playMode, onPlay, onStop, onTempo, onSignature, extra, modeControls }: Props) {
  const { beats, unit } = view.timeSignature;
  const beatChoices = Array.from({ length: Math.max(BEATS_MAX, beats) }, (_, i) => i + 1);
  const unitChoices = UNITS.includes(unit) ? UNITS : [...UNITS, unit].sort((a, b) => a - b);

  return (
    <div className="transport">
      <div className="transport-buttons">
        <button
          type="button"
          className="transport-btn play"
          aria-label="Play"
          aria-pressed={playing}
          data-hint={playMode ? `Starts playing the ${playMode}. Space also plays and stops.` : "Starts playback. Space also plays and stops."}
          onClick={onPlay}
        >
          <svg viewBox="0 0 16 16" aria-hidden>
            <path d="M4 2.5v11l9-5.5z" fill="currentColor" />
          </svg>
        </button>
        <button
          type="button"
          className="transport-btn"
          aria-label="Stop"
          data-hint="Stops playing. Space also plays and stops."
          onClick={onStop}
        >
          <svg viewBox="0 0 16 16" aria-hidden>
            <rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="currentColor" />
          </svg>
        </button>
        {extra}
      </div>
      {modeControls}
      <div className="tempo">
        <BpmField bpm={view.bpm} onCommit={onTempo} />
        <div className="field-caption tempo-caption">
          BPM
          <div className="signature-choice" data-hint="How many beats make a bar.">
            <ListPicker
              className="signature-trigger"
              label="Beats per bar"
              options={beatChoices.map(signatureOption)}
              value={String(beats)}
              placeholder={String(beats)}
              onCommit={(id) => onSignature(Number(id), unit)}
            />
          </div>
          /
          <div className="signature-choice" data-hint="Which note value is one beat: 4 is a quarter note, 8 an eighth.">
            <ListPicker
              className="signature-trigger"
              label="Beat note value"
              options={unitChoices.map(signatureOption)}
              value={String(unit)}
              placeholder={String(unit)}
              onCommit={(id) => onSignature(beats, Number(id))}
            />
          </div>
        </div>
      </div>
      <PositionReadout latest={latest} positionChangedRef={positionChangedRef} bpm={view.bpm} signature={view.timeSignature} sampleRate={sampleRate} playMode={playMode} />
    </div>
  );
}
