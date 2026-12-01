import type { KeyboardEvent } from "react";
import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { FattenerTilt } from "./FattenerTilt";
import { FATTENER_RANGES, fattenerBank, tiltSampleRate, type FattenerBank } from "./fattenerModel";
import "./fattenerEditor.css";

type Props = {
  editor: MixerPanelInsertEditor;
  trackName: string;
  sampleRate: number;
  onActiveChange?: (active: boolean) => void;
};

const neutral: FattenerBank = [0, 0];
const percent = (value: number) => `${Math.round(value * 100)}%`;
const signedPercent = (value: number) => `${Math.round(value * 100) > 0 ? "+" : ""}${percent(value)}`;

export function FattenerEditor({ editor, trackName, sampleRate, onActiveChange }: Props) {
  const { detail, close } = editor;
  const { active, params, preset, factoryPresets } = detail;
  const { shown, begin, set, submit, cancel, locked } = useInsertBank(editor, params.length === FATTENER_RANGES.length);
  const bank = fattenerBank([
    shown?.index === 0 ? shown.value : params[0],
    shown?.index === 1 ? shown.value : params[1],
  ]);
  const control = (index: 0 | 1) => ({
    begin: () => begin(index),
    set: (value: number) => set(index, value),
  });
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
          disabled={locked}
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
        disabled={locked || options.length === 0}
        onCommit={(name) => void submit(({ applyPreset }) => applyPreset(name))}
      />
    </>
  );
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  };

  return (
    <div onKeyDown={onKeyDown}>
      <InsertEditorShell
        title="Fattener"
        trackName={trackName}
        actions={actions}
        display={(
          <InsertEditorSection title="Colour tilt" className="fattener-section">
            <FattenerTilt bank={active ? bank : neutral} sampleRate={tiltSampleRate(sampleRate)} />
          </InsertEditorSection>
        )}
      >
        <InsertEditorSection title="Macros" className="fattener-section">
          <div className="fattener-macros" role="group" aria-disabled={locked || undefined} onBlur={cancel}>
            <Knob id={FATTENER_RANGES[0].id} param={FATTENER_RANGES[0]} value={bank[0]} label="Amount" name="Amount"
              size={48} control={control(0)} disabled={locked} format={percent} does="Adds drive and compression and blends in the processed signal." />
            <Knob id={FATTENER_RANGES[1].id} param={FATTENER_RANGES[1]} value={bank[1]} label="Colour" name="Colour"
              size={48} control={control(1)} disabled={locked} format={signedPercent} does="Tilts toward lows or highs before saturation." />
          </div>
        </InsertEditorSection>
      </InsertEditorShell>
    </div>
  );
}
