import { useState } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import type { InsertEditorContext } from "../../mixer/insertEditorRegistry";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { INIT, PARAMS, quarters, timing, validBank, windowUnits } from "./halfTime";
import { Signal, TimingDiagram } from "./HalfTimeDisplay";
import "./halfTime.css";

const knobs = [
  { index: 2, label: "Smoothing", does: "Crossfade at capture boundaries.",
    format: (v: number) => `${Number((v * 0.3).toFixed(1))} ms` },
  { index: 3, label: "Mix", does: "Blend the slowed signal with the original.",
    format: (v: number) => `${Math.round(v * 100)}%` },
  { index: 4, label: "Output", does: "Adjust the slowed signal before mixing.",
    format: (v: number) => `${v >= 0.05 ? "+" : ""}${Number(v.toFixed(1))} dB` },
];

export function HalfTimeEditor({ editor, trackName, bpm, timeSignature, latestLive }: InsertEditorContext & { editor: MixerPanelInsertEditor }) {
  const { detail, close } = editor;
  const [view, setView] = useState(0);
  const valid = validBank(detail.params);
  const bank = useInsertBank(editor, valid);
  if (!valid) return <p role="status">Half-time settings unavailable.</p>;
  const params = detail.params.map((v, i) => bank.shown?.index === i ? bank.shown.value : v);
  const model = timing(params, bpm);
  const units = windowUnits(timeSignature);
  const selected = detail.preset ?? (INIT.every((v, i) => v === detail.params[i]) ? "Init" : null);
  const actions = ["Init", ...detail.factoryPresets].map(name => (
    <button type="button" className="ht-preset" key={name} aria-pressed={name === selected}
      aria-disabled={bank.locked || undefined} onClick={() => {
        bank.cancel();
        if (name === "Init") void bank.submit(({ setParams }) => setParams(INIT));
        else void bank.submit(({ applyPreset }) => applyPreset(name));
      }}>{name}</button>
  ));
  const display = (
    <div className="dcard ht-display">
      <div className="ht-head">
        <h3 className="dcard-title">{view === 0 ? "Record and play back" : "Before and after"}</h3>
        <Segmented name="View" min={0} value={view} options={["Timing", "Signal"]} onChange={setView}
          does="Switch between a timing model and live insert peaks." />
      </div>
      {view === 0 ? <TimingDiagram model={model} windowLabel={units.labels[model.window]} /> :
        !detail.active ? <div className="ht-plot ht-empty" role="status">Bypassed</div> :
        <Signal seconds={model.seconds} latestLive={latestLive} target={detail} pending={bank.locked} />}
      <div className="ht-legend">
        <span>{view === 0 ? "Recording at full speed" : "Input peak"}</span>
        <span>{view === 0 ? `Playing back at ${model.speed ? "quarter" : "half"} speed` : "Output peak"}</span>
      </div>
    </div>
  );

  return (
    <div className="half-time" onBlur={bank.cancel} onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
    }}>
      <InsertEditorShell title="Half-time" trackName={trackName} actions={actions} display={display}>
        <InsertEditorSection title="Speed">
          <Segmented id="speed" name="Speed" min={0} value={model.speed} options={["Half speed", "Quarter speed"]}
            icons={["½", "¼"]} does="Choose the playback rate of the captured slice."
            disabled={bank.locked} onChange={v => bank.set(0, v)} />
        </InsertEditorSection>
        <InsertEditorSection title={units.counts ? "Window · quarter notes" : "Window"}>
          <Segmented id="window" name="Window length" min={0} value={model.window} keys={quarters} options={units.labels} icons={units.counts}
            does="Restart capture every one, two, four or eight quarter notes."
            disabled={bank.locked} onChange={v => bank.set(1, v)} />
        </InsertEditorSection>
        <div className="dcard ht-knobs">
          {knobs.map(({ index, label, format, does }) => (
            <Knob key={index} id={PARAMS[index].id} label={label} name={label} param={{ ...PARAMS[index], curve: "lin" }}
              value={params[index]} format={format} does={does} size={42} disabled={bank.locked}
              control={{ begin: () => bank.begin(index), set: v => bank.set(index, v) }} />
          ))}
        </div>
      </InsertEditorShell>
      <div role="status">{bank.refused ? "Change wasn’t applied." : !detail.active && view === 0 ? "Bypassed" : null}</div>
    </div>
  );
}
