import type { UnlistenFn } from "@tauri-apps/api/event";
import type { AudioEvent, AudioEventKind } from "./api/generated/contract";
import { invokeCommand, listenEvent } from "./api/ipc";

export type { AudioEvent, AudioEventKind, AudioSettings, LogEntry, OutputDto as Output } from "./api/generated/contract";

/** Events that get the warning style: playback stopped, or something went wrong. */
export function eventWarns(kind: AudioEventKind): boolean {
  return kind !== "opened" && kind !== "switched";
}

/** The id `audioSelect` takes for "follow the system default". */
export const SYSTEM_DEFAULT = "default";

export const audioOutputs = () => invokeCommand("audio_outputs");
export function audioSelect(id: string): Promise<void>;
export function audioSelect(id: string): Promise<void | null> {
  return invokeCommand("audio_select", { id });
}
export const audioSettings = () => invokeCommand("audio_settings");
export function audioSetGuard(on: boolean): Promise<void>;
export function audioSetGuard(on: boolean): Promise<void | null> {
  return invokeCommand("audio_set_guard", { on });
}
export function testTone(on: boolean): Promise<void>;
export function testTone(on: boolean): Promise<void | null> {
  return invokeCommand("test_tone", { on });
}
export const liveEndpoint = () => invokeCommand("live_endpoint");
export const audioLog = () => invokeCommand("audio_log");

export function onAudioEvent(handler: (e: AudioEvent) => void): Promise<UnlistenFn> {
  return listenEvent("audio-event", (e) => handler(e.payload));
}
