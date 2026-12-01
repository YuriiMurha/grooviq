import { useId, type KeyboardEvent } from "react";
import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import type { ParamRange } from "../controls/paramDrag";
import { Segmented } from "../controls/Segmented";
import { PeakComparison } from "./PeakComparison";
import { useInsertBank } from "./useInsertBank";
import "./drumShaper.css";

// Drum Shaper's native SPEC order. Copy only the edited index to preserve interpolated settings.
const INIT = [0, 0, 0, 1, 0, 1, 0] as const;
const range = (index: number, min: number, max: number): ParamRange =>
  ({ min, max, default: INIT[index], curve: "lin", stepped: false });
const db = (value: number) => {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded} dB`;
};
const percent = (value: number) => `${Math.round(value * 100)}%`;
const KNOBS = [
  { index: 0, id: "attack", label: "Attack", param: range(0, -12, 12), format: db, does: "Boost or reduce the transient." },
  { index: 1, id: "sustain", label: "Sustain", param: range(1, -12, 12), format: db, does: "Boost or reduce the body and tail." },
  { index: 4, id: "saturation", label: "Saturation", param: range(4, 0, 1), format: percent, does: "Add soft saturation to the shaped signal." },
  { index: 5, id: "mix", label: "Mix", param: range(5, 0, 1), format: percent, does: "Blend the processed signal with the dry input." },
  { index: 6, id: "output", label: "Output", param: range(6, -24, 12), format: db, does: "Trim the processed signal before the mix." },
];
const SELECTORS = [
  { index: 2, id: "mode", name: "Detector", options: ["Kick", "Snare", "Bus"], does: "Choose a detector tuned to the source." },
  { index: 3, id: "shape", name: "Curve", options: ["Sharp", "Natural", "Smooth"], does: "Choose how strongly the detector emphasizes transients." },
];
const INIT_OPTION = "Init";

export function DrumShaperEditor(editor: MixerPanelInsertEditor) {
  const { detail, close } = editor;
  const blendId = useId();
  const valid = detail.params.length === INIT.length;
  const bank = useInsertBank(editor, valid);
  const isInit = detail.preset === null && INIT.every((value, index) => detail.params[index] === value);
  const reset = () => {
    bank.cancel();
    if (!isInit) void bank.submit(({ setParams }) => setParams(INIT));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  };

  return (
    <section className="drum-shaper" aria-label="Drum Shaper controls" onKeyDown={onKeyDown} onBlur={bank.cancel}>
      <div className="ds-heading">
        <h3>Drum Shaper</h3>
        <span>{detail.active ? "Active" : "Bypassed"}</span>
      </div>
      {valid && (
        <div className="ds-presets">
          <ListPicker
            label="Preset"
            options={[INIT_OPTION, ...detail.factoryPresets].map((name) => ({ id: name, name }))}
            value={isInit ? INIT_OPTION : detail.preset}
            placeholder="Custom"
            disabled={bank.locked}
            reason="A mixer edit is pending."
            onCommit={(name) => {
              if (name === INIT_OPTION) reset();
              else void bank.submit(({ applyPreset }) => applyPreset(name));
            }}
          />
          <button className="btn" type="button" aria-disabled={bank.locked || undefined} onClick={reset}>Reset</button>
        </div>
      )}
      <PeakComparison target={valid && !editor.pending ? detail : null} />
      {valid && (
        <div className="ds-parameters">
          {SELECTORS.map(({ index, id, name, options, does }) => {
            const value = bank.shown?.index === index ? bank.shown.value : detail.params[index];
            const lower = Math.floor(value);
            const blended = lower >= 0 && lower < options.length - 1 && lower !== value;
            const blend = Math.round((value - lower) * 100);
            const description = blended ? `${blendId}-${id}` : undefined;
            return (
              <div key={id} className="ds-selector">
                <span>{name}</span>
                <div onClick={(event) => {
                  // The existing segmented control rounds for its radio focus. Clicking the nearest
                  // segment of a stored blend also lets the user choose that exact anchor.
                  if (blended && event.target instanceof Element && event.target.closest('[aria-checked="true"]')) {
                    bank.set(index, Math.round(value));
                  }
                }}>
                  <Segmented id={id} name={name} min={0} options={options} value={value} does={does}
                    disabled={bank.locked} describedBy={description} onChange={(next) => bank.set(index, next)} />
                </div>
                {blended && <span id={description} className="ds-blend">{options[lower]} {100 - blend}% · {options[lower + 1]} {blend}%</span>}
              </div>
            );
          })}
          <div className="ds-knobs" role="group" aria-label="Shaping">
            {KNOBS.map(({ index, id, label, param, format, does }) => (
              <Knob key={id} id={id} label={label} name={label} param={param} size={38}
                disabled={bank.locked} value={bank.shown?.index === index ? bank.shown.value : detail.params[index]}
                format={format} does={does}
                control={{ begin: () => bank.begin(index), set: (value) => bank.set(index, value) }} />
            ))}
          </div>
        </div>
      )}
      <div className="ds-write-state" role="status">
        {!valid ? "Parameter bank unavailable." : bank.writing ? "Updating insert…" : bank.refused ? "Change wasn’t applied." : null}
      </div>
    </section>
  );
}
