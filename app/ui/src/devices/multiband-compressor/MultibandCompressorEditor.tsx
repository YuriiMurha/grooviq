import { useMemo, useState, type ReactNode } from "react";
import { ListPicker } from "../../layout/ListPicker";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import type { ParamControl } from "../controls/gesture";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import {
  BAND_NAMES, BAND_PARAMETERS, MULTIBAND_PARAMS, checkedMultibandBank, estimatedSplits, multibandSampleRate,
  type MultibandBand, type MultibandIndex,
} from "./multibandModel";
import { MultibandCrossover, MultibandTransfer } from "./MultibandResponse";
import "./multibandCompressor.css";

type Props = {
  trackName: string;
  params: readonly number[];
  preset: string | null;
  factoryPresets: readonly string[];
  pending?: boolean;
  sampleRate?: number;
  meters?: ReactNode;
  actions?: ReactNode;
  control: (index: MultibandIndex) => ParamControl;
  cancelGesture: () => void;
  onApplyPreset: (name: string) => void;
};

const bandOptions = [...BAND_NAMES];
const hz = (value: number) => `${Math.round(value).toLocaleString("en-US")} Hz`;

/** The caller supplies the displayed bank and owns stale-target and pending gesture cancellation. */
export function MultibandCompressorEditor({
  trackName, params, preset, factoryPresets, pending = false, sampleRate, meters,
  actions, control, cancelGesture, onApplyPreset,
}: Props) {
  const [band, setBand] = useState<MultibandBand>(1);
  const options = useMemo(() => factoryPresets.map(name => ({ id: name, name })), [factoryPresets]);
  const bank = checkedMultibandBank(params);
  if (!bank) {
    return (
      <InsertEditorShell title="Multiband Compressor" trackName={trackName} actions={actions} meters={meters} display={null}>
        <p className="multiband-caption" role="status">Multiband Compressor parameters unavailable.</p>
      </InsertEditorShell>
    );
  }

  const rate = multibandSampleRate(sampleRate);
  const splits = estimatedSplits(bank[7], bank[8], rate);
  const bandName = BAND_NAMES[band];
  const nominalRange = [
    `Below ${hz(splits[0])}`,
    `${hz(splits[0])} – ${hz(splits[1])}`,
    `Above ${hz(splits[1])}`,
  ][band];
  const knobs = (indices: readonly MultibandIndex[], columnsClass: string, namePrefix = "") => {
    return (
      <div className={`multiband-knobs ${columnsClass}`}>
        {indices.map(index => {
          const { id, label, range, unit, hint } = MULTIBAND_PARAMS[index];
          return (
            <Knob key={id} id={id} param={range} value={bank[index]} label={label} name={namePrefix + label}
              size={40} control={control(index)} disabled={pending} does={hint}
              format={value => unit === "%" ? `${Math.round(value * 100)}%`
                : unit === "Hz" ? hz(value) : `${value.toFixed(1)} dB`} />
          );
        })}
      </div>
    );
  };

  return (
    <InsertEditorShell title="Multiband Compressor" trackName={trackName} meters={meters}
      actions={(
        <>
          {actions}
          <ListPicker label="Factory preset" options={options} value={preset}
            placeholder={options.length ? "Choose preset…" : "No factory presets"}
            disabled={pending || options.length === 0}
            onCommit={onApplyPreset} />
        </>
      )}
      display={(
        <InsertEditorSection title="Crossover" className="multiband-crossover">
          <MultibandCrossover splits={splits} sampleRate={rate} band={band} />
          {knobs([7, 8], "multiband-pair")}
          <p className="multiband-caption">
            Estimated at {rate / 1000} kHz · Low / Mid {hz(splits[0])} · Mid / High {hz(splits[1])}
          </p>
        </InsertEditorSection>
      )}>
      <div className="multiband-sections">
        <InsertEditorSection title="Global dynamics" className="multiband-global">
          {knobs([0, 1, 2, 3], "multiband-global-knobs")}
        </InsertEditorSection>
        <InsertEditorSection title="Band controls" className="multiband-band-section">
          <div className="multiband-band" data-band={band}>
            <Segmented name="Band to edit" options={bandOptions} min={0} value={band}
              does="Selects the band to edit. All three bands process."
              className="multiband-focus"
              onChange={index => {
                if (index === 0 || index === 1 || index === 2) {
                  cancelGesture();
                  setBand(index);
                }
              }} />
            <p className="multiband-caption">{nominalRange} nominal · All three bands process</p>
            {knobs(BAND_PARAMETERS[band], "multiband-band-knobs", `${bandName} `)}
          </div>
        </InsertEditorSection>
        <InsertEditorSection title={`${bandName} transfer`} className="multiband-transfer">
          <MultibandTransfer bank={bank} band={band} />
        </InsertEditorSection>
        <InsertEditorSection title="I/O" className="multiband-io">
          {knobs([10, 9], "multiband-pair")}
        </InsertEditorSection>
      </div>
    </InsertEditorShell>
  );
}
