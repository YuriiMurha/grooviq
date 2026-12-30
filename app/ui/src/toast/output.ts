import { eventWarns, type AudioEvent, type LogEntry } from "../audio";
import type { Notify, ToastAction } from "./action";

const settings: ToastAction = { command: "settings", label: "Open Settings" };
export const noOutput = "No audio output is available. Check that headphones or speakers are connected, or choose an output in Settings.";

export function previewUnavailable(show: Notify) {
  show(noOutput, true, settings);
}

// Live events identify the output. The startup log only carries the original
// sentence, so recognize the output warnings from events.rs there alone.
export function reportOutput(show: Notify, entry: AudioEvent | LogEntry) {
  const { message } = entry;
  if ("kind" in entry) {
    if (entry.kind === "no-device" || (entry.kind === "lost" && !entry.output)) return previewUnavailable(show);
    if (entry.kind === "guard-stopped") return stopped(entry.output?.name);
    if (entry.kind === "open-failed") return failed(entry.output?.name);
    return show(message, eventWarns(entry.kind));
  }
  if (message === "No output device: nothing can play" || message === "The chosen output is gone, and there is no other") {
    return previewUnavailable(show);
  }
  const guard = /^Playback stopped: sound would have moved to (.+), which may be heard in the room$/s.exec(message);
  if (guard) return stopped(guard[1]);
  if (message.startsWith("Could not open ") && message.endsWith(")")) return failed();
  show(message, true);

  function stopped(name = "the new output") {
    show(`Playback stopped because ${name} may play out loud. Check the output in Settings before pressing Play.`, true, settings);
  }
  function failed(name = "the selected output") {
    show(`Grooviq couldn’t play through ${name}. Check the connection or choose another output in Settings.`, true, settings, message);
  }
}
