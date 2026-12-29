import type { Notify, ToastAction } from "./action";

export const settings: ToastAction = { command: "settings", label: "Open Settings" };
export const noOutput = "No audio output is available. Connect headphones or speakers, then choose an output in Settings.";

export function previewUnavailable(show: Notify) {
  show(noOutput, true, settings);
}
