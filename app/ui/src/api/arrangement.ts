import { historyAction, historyLabel } from "../project/historyLabel";
import type { ProjectView } from "./generated/contract";
import { invoke } from "@tauri-apps/api/core";
import { invokeCommand } from "./ipc";
import type { ArrangementEdit, AutomationPoint, ClipContent as WireClipContent, CommandMap, LoopRegion } from "./generated/contract";
import { decodeWaveform } from "./waveform";

export type ArrangementStamp = Readonly<Pick<CommandMap["arrangement_edit"]["args"], "generation" | "revision">>;
export type { AutomationTarget, ClipSummary, LoopRegion, ProjectHistoryReply } from "./generated/contract";
export type CurvePoint = Readonly<AutomationPoint>;

// Callers can supply readonly points and retain readonly snapshots across asynchronous reads.
type ReadonlyArrays<T> = T extends readonly (infer Item)[] ? readonly ReadonlyArrays<Item>[]
  : T extends object ? { [K in keyof T]: ReadonlyArrays<T[K]> }
  : T;

export type ClipContent = ReadonlyArrays<WireClipContent>;
export type PatternContent = Extract<ClipContent, { type: "pattern" }>;
export type AudioContent = Extract<ClipContent, { type: "audio" }>;
export type AutomationContent = Extract<ClipContent, { type: "automation" }>;
export type ArrangementOperation = ReadonlyArrays<ArrangementEdit>;
export type ArrangementPage = ReadonlyArrays<CommandMap["arrangement_view"]["reply"]>;
export type ArrangementSeekReply = CommandMap["arrangement_seek"]["reply"];
export type ArrangementReply = ReadonlyArrays<CommandMap["arrangement_edit"]["reply"]>;

const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;
export function validateStamp(stamp: ArrangementStamp): void {
  if (!integer(stamp.generation) || !integer(stamp.revision)) throw new Error("Invalid arrangement stamp");
}
export function validateAudioTicket(ticket: number): void {
  if (!integer(ticket) || ticket === 0) throw new Error("Invalid media ticket");
}
export function encodeArrangementBatch(operations: readonly ArrangementOperation[]): string {
  if (operations.length > 100_000) throw new Error("Arrangement operation limit exceeded");
  const encoded = JSON.stringify(operations);
  if (new TextEncoder().encode(encoded).length > 64 * 1024 * 1024) throw new Error("Arrangement request exceeds 64 MiB");
  return encoded;
}
export const arrangementView = (offset = 0, limit = 256): Promise<ArrangementPage> => invokeCommand("arrangement_view", { offset, limit });
export function arrangementEdit(stamp: ArrangementStamp, operations: readonly ArrangementOperation[]) {
  validateStamp(stamp);
  // Callers may pass a whole arrangement page as the stamp; send only its identity.
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_edit", { generation, revision, editsJson: encodeArrangementBatch(operations) });
}
export function arrangementHistory(stamp: ArrangementStamp, undo: boolean) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_history", { generation, revision, undo });
}
export async function historyHead(undo: boolean, view?: Pick<ProjectView, "channels">) {
  const head = await invokeCommand("history_head", { undo });
  if (!head) return null;
  const label = historyLabel(head, view);
  return { ...head, label, action: historyAction(head), destination: label === head.label ? null : label };
}
export const stepHistoryHead = (generation: number, undo: boolean, token: string) =>
  invokeCommand("step_history_head", { generation, undo, token });

export function arrangementCurve(stamp: ArrangementStamp, clip: number) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_curve", { generation, revision, clip });
}
export function audioImport(stamp: ArrangementStamp, input: Omit<CommandMap["audio_import"]["args"], keyof ArrangementStamp>) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  const { track, startTick, name, path, ticket } = input;
  validateAudioTicket(ticket);
  return invokeCommand("audio_import", { generation, revision, track, startTick, name, path, ticket });
}
export function audioRelink(stamp: ArrangementStamp, asset: number, path: string, ticket: number) {
  validateStamp(stamp);
  validateAudioTicket(ticket);
  const { generation, revision } = stamp;
  return invokeCommand("audio_relink", { generation, revision, asset, path, ticket });
}
/** Pending server request identities are available in arrangementView while preparation awaits. */
export const audioCancel = (request: number) => invokeCommand("audio_cancel", { request });
export function audioCancelTicket(ticket: number) {
  validateAudioTicket(ticket);
  return invokeCommand("audio_cancel_ticket", { ticket });
}
export async function arrangementWaveform(input: { generation: number; asset: number; request: number; start: number; end: number; bins: number }) {
  const packet = await invoke<ArrayBuffer>("arrangement_waveform", input);
  const decoded = decodeWaveform(packet);
  if (decoded.generation !== BigInt(input.generation) || decoded.request !== BigInt(input.request) || decoded.asset !== input.asset) throw new Error("Stale waveform reply");
  return decoded;
}
export function arrangementMode(stamp: ArrangementStamp, mode: CommandMap["arrangement_mode"]["args"]["mode"]) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_mode", { generation, revision, mode });
}
export function arrangementLoop(stamp: ArrangementStamp, region: LoopRegion | null) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_loop", { generation, revision, region });
}
export function arrangementSeek(stamp: ArrangementStamp, tick: number) {
  validateStamp(stamp);
  const { generation, revision } = stamp;
  return invokeCommand("arrangement_seek", { generation, revision, tick });
}
