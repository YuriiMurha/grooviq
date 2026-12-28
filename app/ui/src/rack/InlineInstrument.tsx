import { Icon } from "../kit/icons";
import { useState } from "react";
import type { ChannelView } from "../api/project";
import { Knob } from "../devices/controls/Knob";
import { formatValue as formatSampler, samplerParam } from "../devices/sampler/samplerLayout";
import { formatValue as formatSynth, synthParam } from "../devices/synth/synthLayout";
import { useDeviceParams } from "../devices/useDeviceParams";
import { useAutomationCreation, useAutomationGestureGuard } from "../playlist/automation/creationContext";
import { adjacentPreset } from "./presetStep";
import { historyDragActive } from "../project/noteHistory";

const synthControls = ["filter_cutoff", "filter_drive", "glide", "master"];
const samplerControls = ["cutoff", "res", "glide", "gain"];

export function InlineInstrument({ channel, onError }: { channel: ChannelView; onError: (message: string) => void }) {
  const synth = channel.kind === "synth";
  const param = synth ? synthParam : samplerParam;
  const params = useDeviceParams(channel.id, synth ? channel.synth : channel.sampler, id => param(id).default, onError);
  const automation = useAutomationCreation();
  useAutomationGestureGuard(params.hasActiveChanges);
  const [loading, setLoading] = useState(false);
  const step = (direction: -1 | 1) => {
    const label = direction === 1 ? "Next preset" : "Previous preset";
    return <button type="button" className="roll-tool" aria-label={label} data-hint={label}
      aria-disabled={loading} onClick={() => {
        if (loading) return;
        setLoading(true);
        const preset = adjacentPreset(channel.preset, direction);
        void params.send({ kind: "loadSynthPreset", channel: channel.id, preset }).finally(() => setLoading(false));
      }}>
      <Icon name={direction === 1 ? "chevron-right" : "chevron-left"} />
    </button>;
  };
  return <div className="inline-instrument" role="group" aria-label={`${channel.name} controls`}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || (!historyDragActive() && !params.hasActiveChanges())) return;
      event.preventDefault();
      params.cancelAll();
    }}>
    <b>{channel.name}</b>
    <div className="inline-preset">
      {synth && step(-1)}
      <span aria-live="polite">{synth ? channel.preset ?? "Modified" : channel.sampleName ?? "No sample"}</span>
      {synth && step(1)}
    </div>
    <div className="inline-knobs">
      {(synth ? synthControls : samplerControls).map(id => {
        const p = param(id);
        return <Knob key={id} id={id} param={p} name={p.name} label={p.label} does={p.does}
          value={params.value(id)} size={26} row
          format={v => synth ? formatSynth(synthParam(id), v) : formatSampler(samplerParam(id), v)}
          control={{ begin: () => params.begin(id), set: value => params.set(id, value) }}
          onContextAction={automation ? (anchor, at) => automation.open({
            type: "instrumentParam", channel: channel.id, instrument: synth ? "synth" : "sampler", param: id,
          }, params.value(id), anchor, at) : undefined} />;
      })}
    </div>
  </div>;
}
