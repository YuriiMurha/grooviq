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
      if (value.key) label = "key " + NOTE_NAMES[value.key.root] + " " + scaleLabel(value.key.scale);
      break;
    case "tempo": label = "Tempo " + Number(value.bpm.toFixed(2)) + " BPM"; break;
    case "swing": label = "Swing " + Math.round(value.swing * 100) + "%"; break;
    case "length": label = "Pattern length " + value.steps + " steps"; break;
    case "choke": label = "Choke group " + value.group; break;
    case "preset": if (value.name) label = "Preset " + value.name; break;
    case "rename": label = "name " + value.name; break;
  }
  const chars = Array.from(label.trim().replace(/\s+/gu, " "));
  return chars.length > 40 ? chars.slice(0, 39).join("") + "…" : chars.join("");
}

const pastTense: Record<string, string> = {
  Bring: "Brought", Send: "Sent", Add: "Added", Remove: "Removed", Move: "Moved", Resize: "Resized", Edit: "Edited",
  Change: "Changed", Copy: "Copied", Delete: "Deleted", Place: "Placed", Trim: "Trimmed",
  Mute: "Muted", Unmute: "Unmuted", Solo: "Soloed", Unsolo: "Unsoloed", Record: "Recorded",
  Rename: "Renamed", Make: "Made", Swap: "Swapped",
};

/** The action and the destination of Undo can describe opposite values. Use the
 * native action for the former. Length supplies only the inverse step count. */
export function historyAction(head: HistoryHead): string {
  const { label, value } = head;
  if (value?.kind === "length") return "Changed pattern length";
  if (value?.kind === "rename") return "Renamed pattern";
  if (value?.kind === "tempo" && /^Tempo [0-9.]+$/u.test(label)) return "Set tempo to " + label.slice(6) + " BPM";
  if (value?.kind === "swing") return "Changed swing";
  if (value?.kind === "key") return "Changed project key";
  if (value?.kind === "instrument") {
    const fields = value.values.map(({ param }) =>
      (value.instrument === "synth" ? synthParam(param) : samplerParam(param)).name);
    const sound = label.match(/ of (.+)$/u)?.[1];
    return "Changed " + fields.join(" and ") + (sound ? " on " + sound : "");
  }
  if (label.startsWith("Time signature ")) return "Set time signature to " + label.slice("Time signature ".length);
  const step = /^(Add|Remove) step (\d+) on (.+)$/u.exec(label);
  if (step) return step[1] === "Add" ? `Placed ${step[3]} on step ${step[2]}` : `Removed ${step[3]} from step ${step[2]}`;
  const [verb, ...rest] = label.split(" ");
  if (!Object.hasOwn(pastTense, verb)) return "Changed " + label.charAt(0).toLowerCase() + label.slice(1);
  const subject = rest.join(" ");
  const clip = head.channel === null && head.pattern === null && !subject.startsWith("mixer track ") &&
    (verb === "Place" || verb === "Move" || verb === "Remove");
  return pastTense[verb] + (clip ? " clip " : " ") + subject;
}
