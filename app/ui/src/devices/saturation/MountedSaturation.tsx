import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { SaturationTransferPreview } from "./SaturationTransferPreview";
import { isSaturationInit, readSaturationBank, SATURATION_INIT, SATURATION_MODELS, SATURATION_PARAMS } from "./saturationParams";
import "./saturation.css";

const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;
const [MODEL, DRIVE, TONE, BOOST, LOW_CUT, HIGH_CUT, AUTO_GAIN, MIX, OUTPUT] = SLOTS;
type KnobSlot = Exclude<(typeof SLOTS)[number], typeof MODEL>;

function formatValue(value: number, unit: "%" | "dB" | "Hz") {
  const rounded = (amount: number) => Number(amount.toFixed(2));
  if (unit === "%") return `${rounded(value * 100)}%`;
  if (unit === "Hz" && value >= 1000) return `${rounded(value / 1000)} kHz`;
  if (unit === "Hz") return `${Number(value.toFixed(1))} Hz`;
  return `${rounded(value)} ${unit}`;
}

export function MountedSaturation({ editor, trackName }: Readonly<{
  editor: MixerPanelInsertEditor;
  trackName: string;
}>) {
  const { close, detail } = editor;
  const checked = readSaturationBank(detail);
  const bank = useInsertBank(editor, checked !== null);
  const shown = bank.shown;
  const values = checked && shown ? checked.map((value, index) => index === shown.index ? shown.value : value) : checked;
  const isInit = checked !== null && isSaturationInit(checked);
  const reset = () => {
    bank.cancel();
    if (!isInit) void bank.submit(({ setParams }) => setParams([...SATURATION_INIT]));
  };

  const model = SATURATION_PARAMS[MODEL];
  const knobs = (slots: readonly KnobSlot[]) => values && (
    <div className="saturation-knobs">
      {slots.map(index => {
        const param = SATURATION_PARAMS[index];
        return (
          <Knob key={param.id} id={param.id} param={param} value={values[index]}
            label={param.label} name={param.label} does={param.does} size={36} disabled={bank.locked}
            format={value => formatValue(value, param.unit)}
            control={{ begin: () => bank.begin(index), set: value => bank.set(index, value) }} />
        );
      })}
    </div>
  );

  return (
    <div className="saturation-editor" onBlur={bank.cancel}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}>
      <InsertEditorShell title="Saturation" trackName={trackName}
        actions={checked && (
          <>
            <ListPicker label="Preset" options={[...new Set(["Init", ...detail.factoryPresets])].map(name => ({ id: name, name }))}
              value={isInit ? "Init" : detail.preset} placeholder="Custom" disabled={bank.locked}
              reason="A mixer edit is pending."
              onCommit={name => {
                if (name === "Init") reset();
                else void bank.submit(({ applyPreset }) => applyPreset(name));
              }} />
            <button type="button" className="btn" aria-disabled={bank.locked || undefined} onClick={reset}>Reset</button>
          </>
        )}
        display={<SaturationTransferPreview bank={values} active={detail.active} />}>
        {values && (
          <>
            <InsertEditorSection title="Character" className="saturation-character">
              <Segmented id={model.id} name={model.label} options={SATURATION_MODELS} min={model.min}
                value={Math.fround(values[MODEL])} does={model.does} disabled={bank.locked}
                onChange={value => bank.set(MODEL, value)} />
              {knobs([DRIVE, BOOST, AUTO_GAIN])}
            </InsertEditorSection>
            <InsertEditorSection title="Tone & filters" className="saturation-tone">
              {knobs([TONE, LOW_CUT, HIGH_CUT])}
            </InsertEditorSection>
            <InsertEditorSection title="Output" className="saturation-output">
              {knobs([MIX, OUTPUT])}
            </InsertEditorSection>
          </>
        )}
      </InsertEditorShell>
      <div role="status" className="saturation-write-state">
        {bank.writing ? "Updating insert…" : bank.refused ? "Change wasn’t applied." : null}
      </div>
    </div>
  );
}
