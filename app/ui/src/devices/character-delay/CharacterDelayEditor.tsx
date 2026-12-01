import { useId, type ReactNode } from "react";
import type { MixerInsertDetail } from "../../api/mixer";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import type { ParamControl } from "../controls/gesture";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { CharacterDelayDisplay } from "./CharacterDelayDisplay";
import { CHARACTER_DELAY_PARAMS, readCharacterDelayBank } from "./characterDelayParams";
import "./characterDelayEditor.css";

type Props = Readonly<{
  detail: Pick<MixerInsertDetail, "effectId" | "active" | "params">;
  trackName: string;
  hostBpm?: number | null;
  sampleRate?: number;
  pending?: boolean;
  actions?: ReactNode;
  meters?: ReactNode;
  control: (index: number) => ParamControl;
}>;

const descriptions = {
  sync: "Sets how repeat time is measured.",
  division: "Sets the musical length of each repeat.",
  time_ms: "Sets the time between repeats.",
  feedback: "Sets how much of each repeat feeds into the next.",
  ping_pong: "Alternates repeats between the left and right channels.",
  low_cut: "Removes low frequencies from the repeats.",
  high_cut: "Removes high frequencies from the repeats.",
  mix: "Blends the delay with the dry signal.",
  mode: "Selects the delay character.",
  character: "Sets the strength of the selected colour.",
  duck: "Reduces the repeats while the input is loud.",
  modulation_depth: "Sets how far the repeat time moves.",
  modulation_hz: "Sets how quickly the repeat time moves.",
  output: "Trims the output level.",
} as const;

function formatValue(value: number, unit: "%" | "ms" | "Hz" | "dB") {
  if (unit === "%") return `${Math.round(value * 100)}%`;
  if (unit === "dB") return `${value.toFixed(1)} dB`;
  if (unit === "Hz" && value >= 1000) return `${(value / 1000).toFixed(2)} kHz`;
  return `${Number(value.toFixed(2))} ${unit}`;
}

/** Presentational surface for the guarded insert owner. Its bank may include an active preview. */
export function CharacterDelayEditor({ detail, trackName, hostBpm, sampleRate, pending = false, actions, meters, control }: Props) {
  const blendId = useId();
  const bank = readCharacterDelayBank(detail);
  const renderControl = (index: number) => {
    if (!bank) return null;
    const param = CHARACTER_DELAY_PARAMS[index];
    if (param.kind === "host") return null;
    const value = bank[index];
    const does = descriptions[param.id];
    const owner = control(index);
    if (param.kind === "choice") {
      const current = Math.fround(value);
      const selected = Math.round(current);
      const lower = Math.floor(current);
      const blended = param.id === "mode" && current !== lower;
      const upperShare = Math.round((current - lower) * 100);
      return (
        <div className="character-delay-choice" key={param.id}>
          <span>{param.label}</span>
          <div onClick={(event) => {
            if (blended && !pending && event.target instanceof Element && event.target.closest('[aria-checked="true"]')) {
              owner.set(selected);
            }
          }}>
            <Segmented id={param.id} name={param.label} min={param.min} value={selected}
              options={[...param.options]} does={does} onChange={owner.set} disabled={pending}
              describedBy={blended ? blendId : undefined} />
          </div>
          {blended && <span id={blendId}>{param.options[lower]} {100 - upperShare}% · {param.options[lower + 1]} {upperShare}%</span>}
        </div>
      );
    }
    return (
      <Knob key={param.id} id={param.id} param={param} value={value} label={param.label} name={param.label}
        control={owner} format={(current) => formatValue(current, param.unit)} does={does} size={42} disabled={pending} />
    );
  };
  const sync = bank !== null && Math.fround(bank[0]) >= 0.5;

  return (
    <InsertEditorShell title="Character Delay" trackName={trackName} actions={actions} meters={meters}
      display={<CharacterDelayDisplay detail={detail} hostBpm={hostBpm} sampleRate={sampleRate} />}>
      {bank && (
        <div className="character-delay-sections">
          <InsertEditorSection title="Timing" className="character-delay-section character-delay-timing">
            <div className="character-delay-modes">{renderControl(0)}{renderControl(4)}</div>
            {sync ? renderControl(1) : <div className="character-delay-knobs">{renderControl(2)}</div>}
            <div className="character-delay-knobs">
              {renderControl(3)}{renderControl(7)}{renderControl(14)}
            </div>
          </InsertEditorSection>
          <InsertEditorSection title="Colour & duck" className="character-delay-section">
            {renderControl(9)}
            <div className="character-delay-knobs">{renderControl(10)}{renderControl(11)}</div>
          </InsertEditorSection>
          <InsertEditorSection title="Feedback filters & motion" className="character-delay-section character-delay-filters">
            <div className="character-delay-knobs">{[5, 6, 12, 13].map(renderControl)}</div>
          </InsertEditorSection>
        </div>
      )}
    </InsertEditorShell>
  );
}
