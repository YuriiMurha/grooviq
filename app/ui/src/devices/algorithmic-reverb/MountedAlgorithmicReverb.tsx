import { useId } from "react";
import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { AlgorithmicReverbMeters } from "./AlgorithmicReverbMeters";
import { AlgorithmicReverbDisplay } from "./AlgorithmicReverbDisplay";
import { ALGORITHMIC_REVERB_PARAMS, REVERB_INIT, isReverbInit, readAlgorithmicReverbBank } from "./algorithmicReverbParams";
import { reverbAlgorithm } from "./algorithmicReverbTail";
import "./algorithmicReverb.css";

const INIT_OPTION = "Init";
const COLOUR_NAMES = ["Bright", "Warm", "Dark"];

type KnobParam = Extract<(typeof ALGORITHMIC_REVERB_PARAMS)[number], { kind: "knob" }>;

function formatValue(value: number, unit: KnobParam["unit"]) {
  if (unit === "colour") {
    const native = Math.fround(value);
    const lower = Math.floor(native);
    if (native === lower) return COLOUR_NAMES[lower];
    return `${COLOUR_NAMES[lower]}–${COLOUR_NAMES[lower + 1]} ${Math.round((native - lower) * 100)}%`;
  }
  if (unit === "%") return `${Math.round(value * 100)}%`;
  if (unit === "dB") return `${value.toFixed(1)} dB`;
  if (unit === "Hz" && value >= 1000) return `${Number((value / 1000).toFixed(2))} kHz`;
  return `${Number(value.toFixed(2))} ${unit}`;
}

export function MountedAlgorithmicReverb({ editor, trackName }: Readonly<{
  editor: MixerPanelInsertEditor;
  trackName: string;
}>) {
  const { close, detail } = editor;
  const { generation, revision, track, insert, preset, factoryPresets } = detail;
  const blendId = useId();
  const checked = readAlgorithmicReverbBank(detail);
  const bank = useInsertBank(editor, checked !== null);
  const shown = bank.shown;
  const values = checked && shown
    ? checked.map((value, index) => shown.index === index ? shown.value : value)
    : checked;
  const isInit = checked !== null && preset === null && isReverbInit(checked);
  const reset = () => {
    bank.cancel();
    if (!isInit) void bank.submit(({ setParams }) => setParams([...REVERB_INIT]));
  };

  const mode = values && reverbAlgorithm(values[0]);
  const algorithm = ALGORITHMIC_REVERB_PARAMS[0];
  const knobs = (indices: readonly number[]) => (
    <div className="algorithmic-reverb-knobs">
      {values && indices.map(index => {
        const param = ALGORITHMIC_REVERB_PARAMS[index];
        if (param.kind !== "knob") return null;
        return (
          <Knob key={param.id} id={param.id} param={param} value={values[index]}
            label={"shortLabel" in param ? param.shortLabel : param.label}
            name={param.label} does={param.does} format={(value) => formatValue(value, param.unit)}
            control={{ begin: () => bank.begin(index), set: (value) => bank.set(index, value) }}
            size={40} disabled={bank.locked} />
        );
      })}
    </div>
  );

  return (
    <div className="algorithmic-reverb"
      onBlur={bank.cancel}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}>
      <InsertEditorShell title="Algorithmic Reverb" trackName={trackName}
        actions={checked && (
          <>
            <ListPicker label="Preset" options={[INIT_OPTION, ...factoryPresets].map(name => ({ id: name, name }))}
              value={isInit ? INIT_OPTION : preset} placeholder="Custom" disabled={bank.locked}
              reason="A mixer edit is pending."
              onCommit={(name) => {
                if (name === INIT_OPTION) reset();
                else void bank.submit(({ applyPreset }) => applyPreset(name));
              }} />
            <button type="button" className="btn" aria-disabled={bank.locked || undefined} onClick={reset}>Reset</button>
          </>
        )}
        display={<AlgorithmicReverbDisplay bank={values} active={detail.active} />}
        meters={<AlgorithmicReverbMeters key={`${generation}:${revision}:${track}:${insert}:${detail.active}`} detail={detail} />}>
        {mode && (
          <>
            <InsertEditorSection title="Space" className="algorithmic-reverb-space">
              <Segmented id={algorithm.id} name={algorithm.label} options={mode.options} min={0} value={mode.selected}
                does={algorithm.does} disabled={bank.locked} describedBy={mode.description ? blendId : undefined}
                onChange={(option) => {
                  const value = mode.values[option];
                  if (typeof value === "number") bank.set(0, value);
                }} />
              {mode.description && <span id={blendId} className="algorithmic-reverb-blend">{mode.description}</span>}
              {knobs([2, 3, 4, 5, 6, 12])}
            </InsertEditorSection>
            <InsertEditorSection title="Tone" className="algorithmic-reverb-tone">{knobs([1, 7, 8])}</InsertEditorSection>
            <InsertEditorSection title="Output" className="algorithmic-reverb-output">{knobs([9, 10, 11])}</InsertEditorSection>
          </>
        )}
      </InsertEditorShell>
      <div role="status" className="algorithmic-reverb-write-state">
        {bank.writing ? "Updating insert…" : bank.refused ? "Change wasn’t applied." : null}
      </div>
    </div>
  );
}
