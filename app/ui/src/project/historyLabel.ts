import type { HistoryHead, ProjectView } from "../api/generated/contract";
import { formatValue as formatSampler, samplerParam } from "../devices/sampler/samplerLayout";
import { formatValue as formatSynth, synthParam } from "../devices/synth/synthLayout";
import { formatPan, formatVolume } from "../rack/mixFormat";
import { NOTE_NAMES, scaleLabel } from "../roll/scales";

/** The destination of Undo or Redo uses exactly the units shown on its control. */
export function historyLabel(head: HistoryHead, view?: Pick<ProjectView, "channels">): string {
  const value = head.value;
  if (!value) return head.label;
  const channel = view?.channels.find(c => c.id === head.channel);
  let label = head.label;
  switch (value.kind) {
    case "instrument":
      label = value.values.map(({ param, value: v }) => {
        if (value.instrument === "synth") {
          const field = synthParam(param);
          return field.name + " " + formatSynth(field, v);
        }
        const field = samplerParam(param);
        return field.name + " " + formatSampler(field, v);
      }).join(", ");
      break;
    case "mix":
      if (channel && channel.volume !== value.volume) label = formatVolume(value.volume) + " on " + channel.name;
      else if (channel && channel.pan !== value.pan) label = "Pan " + formatPan(value.pan) + " on " + channel.name;
      break;
    case "key":
      if (value.key) label = NOTE_NAMES[value.key.root] + " " + scaleLabel(value.key.scale);
      break;
    case "tempo": label = "Tempo " + Number(value.bpm.toFixed(2)) + " BPM"; break;
    case "swing": label = "Swing " + Math.round(value.swing * 100) + "%"; break;
    case "length": label = "Pattern length " + value.steps + " steps"; break;
    case "choke": label = "Choke group " + value.group; break;
    case "preset": if (value.name) label = "Preset " + value.name; break;
    case "rename": label = "Rename to " + value.name; break;
  }
  const chars = Array.from(label.trim().replace(/\s+/gu, " "));
  return chars.length > 40 ? chars.slice(0, 39).join("") + "…" : chars.join("");
}
