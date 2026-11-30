import type { MixerInsertDetail } from "../../api/mixer";
import { ListPicker } from "../../layout/ListPicker";
import { Knob } from "../controls/Knob";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { FattenerTilt } from "./FattenerTilt";
import { FATTENER_RANGES, fattenerBank, tiltSampleRate, type FattenerBank } from "./fattenerModel";
import { useFattenerMacros } from "./useFattenerMacros";
import type { ReactNode } from "react";
import "./fattenerEditor.css";

type Props = {
  detail: MixerInsertDetail;
  trackName: string;
  pending?: boolean;
  sampleRate?: number;
  meters?: ReactNode;
  onCommitBank: (bank: FattenerBank) => void;
  onApplyPreset: (preset: string) => void;
  onActiveChange?: (active: boolean) => void;
};

const neutral: FattenerBank = [0, 0];
const percent = (value: number) => `${Math.round(value * 100)}%`;
const signedPercent = (value: number) => `${Math.round(value * 100) > 0 ? "+" : ""}${percent(value)}`;

/** A controlled editor. Gestures preview locally and submit one full bank to the guarded host. */
export function FattenerEditor({ detail, trackName, pending = false, sampleRate, meters, onCommitBank, onApplyPreset, onActiveChange }: Props) {
  const { active, params, preset, factoryPresets } = detail;
  const { bank, control, cancel } = useFattenerMacros(detail, fattenerBank(params), pending, onCommitBank);
  const options = factoryPresets.map((name) => ({ id: name, name }));
  const actions = (
    <>
      {onActiveChange && (
        <button
          type="button"
          className="fattener-bypass"
          role="switch"
          aria-label="Fattener enabled"
          aria-checked={active}
          disabled={pending}
          onClick={() => { cancel(); onActiveChange(!active); }}
        >
          {active ? "On" : "Bypassed"}
        </button>
      )}
      <ListPicker
        label="Factory preset"
        value={preset}
        options={options}
        placeholder={options.length ? "Choose preset…" : "No factory presets"}
        disabled={pending || options.length === 0}
        onCommit={(name) => {
          if (pending) return;
          cancel();
          onApplyPreset(name);
        }}
      />
    </>
  );

  return (
    <InsertEditorShell
      title="Fattener"
      trackName={trackName}
      actions={actions}
      meters={meters}
      display={(
        <InsertEditorSection title="Colour tilt" className="fattener-section">
          <FattenerTilt bank={active ? bank : neutral} sampleRate={tiltSampleRate(sampleRate)} />
        </InsertEditorSection>
      )}
    >
      <InsertEditorSection title="Macros" className="fattener-section">
        <div
          className="fattener-macros"
          role="group"
          aria-disabled={pending || undefined}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) cancel();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && cancel()) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <Knob id="amount" param={FATTENER_RANGES[0]} value={bank[0]} label="Amount" name="Amount"
            size={48} control={control(0)} format={percent} does="Adds drive and compression and blends in the processed signal." />
          <Knob id="colour" param={FATTENER_RANGES[1]} value={bank[1]} label="Colour" name="Colour"
            size={48} control={control(1)} format={signedPercent} does="Tilts toward lows or highs before saturation." />
        </div>
      </InsertEditorSection>
    </InsertEditorShell>
  );
}
