import { IPC_LIMITS } from "./generated/contract";
import type { Edit, ExportRequest, OpenReport, PatternStamp } from "./generated/contract";
import { invokeCommand, listenEvent } from "./ipc";
import { invoke } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";

// The shapes and commands of the project session (app/src-tauri/src/project_cmds.rs). Every
// command is async; a failure rejects with a sentence that is fit to show.

export type { ChannelView, Edit, PatternView, ProjectKey, ProjectView, TimeSignature } from "./generated/contract";
export type OpenResult = OpenReport;

export type { ExportFormat, ExportRequest as ExportOptions, ExportResult } from "./generated/contract";

export type { RecoveryView as RecoveryStatus, AutosaveStatus } from "./generated/contract";

export const changedPattern = "The pattern changed and your edit wasn’t applied. Check the selected pattern, then try again.";

/** The sentence to show for a rejected command (they reject with a string; code may throw). */
export function errorText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return message === "The pattern changed before this note edit arrived. Reload its notes." ||
    message === "The pattern changed before this gesture finished. Reload its notes." ? changedPattern : message;
}

export const BPM_MIN = IPC_LIMITS.bpmMin;
export const BPM_MAX = IPC_LIMITS.bpmMax;

export const projectView = () => invokeCommand("project_view");
/** Applies `edit`, made in the project of `generation`. */
export const projectEdit = (edit: Edit, generation: number, stamp?: PatternStamp) =>
  invokeCommand("project_edit", { edit, generation, stamp });
/** Adds a channel playing the file at `path` to the project of `generation`. */
export const channelAdd = (path: string, generation: number) =>
  invokeCommand("channel_add", { path, generation });
export const channelDuplicate = (channel: number, generation: number) =>
  invokeCommand("channel_duplicate", { generation, channel });
/** Points a channel at another sample (relinking a missing one). */
export const channelSetSample = (channel: number, path: string, generation: number) =>
  invokeCommand("channel_set_sample", { channel, path, generation });
/** Plays the channel's sample for a preview: the press, which its release names. Only ever from a
 * click or key press. */
export function channelPreviewOn(channel: number): Promise<number>;
export function channelPreviewOn(channel: number): Promise<number | null> {
  return invokeCommand("channel_preview", { channel, on: true });
}
/** Stops the preview `press` of `channel`. */
export function channelPreviewOff(channel: number, press: number): Promise<null>;
export function channelPreviewOff(channel: number, press: number): Promise<number | null> {
  return invokeCommand("channel_preview", { channel, on: false, press });
}
/** Engine-only preview. Null restores the tempo stored by this project. */
export const tempoLive = (generation: number, bpm: number | null) =>
  invokeCommand("tempo_live", { generation, bpm });
export const transportPlay = () => invokeCommand("transport_play");
export const transportStop = () => invokeCommand("transport_stop");
export const projectNew = () => invokeCommand("project_new");
export const projectOpen = (path: string) => invokeCommand("project_open", { path });
export const projectSave = () => invokeCommand("project_save");
export const projectSaveAs = (path: string) => invokeCommand("project_save_as", { path });
export const projectExport = (path: string, options: ExportRequest) =>
  invokeCommand("project_export", { path, options });
export const projectExportCancel = () => invokeCommand("project_export_cancel");
export const recoveryStatus = () => invokeCommand("recovery_status");
export const recoveryRestore = () => invokeCommand("recovery_restore");
export const recoveryDiscard = () => invokeCommand("recovery_discard");
export const appPendingInput = (generation: number, pending: boolean) =>
  invoke<null>("app_pending_input", { generation, pending });
/** Quits cleanly. The UI never closes the window itself. */
export const appExit = () => invoke<null>("app_exit");

/** Progress of an export, 0..1, at most once per percent. */
export function onExportProgress(handler: (fraction: number) => void): Promise<UnlistenFn> {
  return listenEvent("export-progress", (e) => handler(e.payload));
}

/** An autosave happened, at this unix time (seconds). */
export function onAutosaved(handler: (unixSeconds: number) => void): Promise<UnlistenFn> {
  return listenEvent("project-autosaved", (e) => handler(e.payload));
}

export const autosaveStatus = () => invokeCommand("autosave_status");

/** An autosave failed with an error not announced since the last success. Later failures only:
 * ask `autosaveStatus` for what happened before listening. */
export function onAutosaveFailed(handler: (message: string) => void): Promise<UnlistenFn> {
  return listenEvent("autosave-failed", (e) => handler(e.payload));
}

/** The window was closed, or the app was asked to quit, with unsaved changes or pending input. */
export function onCloseRequested(handler: () => void): Promise<UnlistenFn> {
  return listenEvent("close-requested", () => handler());
}
