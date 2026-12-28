import { invoke } from "@tauri-apps/api/core";
import type { MixerInsertTarget } from "./mixer";

export const MIXER_METER_MAX_TRACKS = 64;
const MAX_U32 = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export type MixerMeterStamp = Readonly<{ generation: number; revision: number }>;
export type MixerMeterRequest = MixerMeterStamp & { readonly tracks: readonly number[] };
export type MixerMeterRow = Readonly<{
  track: number;
  peak: readonly [number, number];
  clipFrame: bigint | null;
}>;
export type MixerMeterCapture = MixerMeterStamp & Readonly<{
  mixRevision: bigint;
  frames: bigint;
  tracks: readonly MixerMeterRow[];
}>;

export type MixerInsertMeterRequest = MixerInsertTarget & Readonly<{ lease: bigint; active: boolean }>;
export type MixerInsertMeterCapture = MixerInsertTarget & Readonly<{
  lease: bigint;
  mixRevision: bigint;
  frames: bigint;
  before: readonly [number, number];
  after: readonly [number, number];
}>;

function isSafeCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isMixerMeterTrack(value: unknown): value is number {
  return isSafeCounter(value) && value > 0 && value <= MAX_U32;
}

export function sameMixerMeterStamp(left: MixerMeterStamp, right: MixerMeterStamp): boolean {
  return left.generation === right.generation && left.revision === right.revision;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeU64(value: unknown): bigint | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 20
    || /[^0-9]/.test(value) || (value.length > 1 && value[0] === "0")) return null;
  const parsed = BigInt(value);
  return parsed <= MAX_U64 ? parsed : null;
}

function isPeak(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function decodeStereoPeak(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [left, right] = raw;
  return isPeak(left) && isPeak(right) ? [left, right] : null;
}

/** Verifies the project stamp and that the sorted capture contains only requested rows. */
export function decodeMixerMeter(raw: unknown, request: MixerMeterRequest): MixerMeterCapture | null {
  if (!record(raw)) return null;
  const { generation, revision, tracks } = raw;
  if (!isSafeCounter(generation) || !isSafeCounter(revision)
    || !sameMixerMeterStamp({ generation, revision }, request)
    || !Array.isArray(tracks) || tracks.length === 0 || tracks.length > MIXER_METER_MAX_TRACKS) return null;
  const frames = decodeU64(raw.frames);
  const mixRevision = decodeU64(raw.mixRevision);
  if (frames === null || frames === 0n || mixRevision === null) return null;

  const rows: MixerMeterRow[] = [];
  let previous = 0;
  for (const row of tracks) {
    if (!record(row)) return null;
    const { track, peak } = row;
    if (!isMixerMeterTrack(track) || track <= previous || !request.tracks.includes(track)) return null;
    const stereo = decodeStereoPeak(peak);
    if (stereo === null) return null;
    const clipFrame = decodeU64(row.clipFrame);
    if (row.clipFrame !== null && (clipFrame === null || clipFrame === 0n || clipFrame > frames)) return null;
    rows.push({ track, peak: stereo, clipFrame });
    previous = track;
  }
  return { generation, revision, mixRevision, frames, tracks: rows };
}

/** One transport call. The webview's meter cache owns serialization and lease cancellation. */
export async function requestMixerMeter(request: MixerMeterRequest): Promise<MixerMeterCapture | null> {
  const { generation, revision, tracks } = request;
  if (!isSafeCounter(generation) || !isSafeCounter(revision)) throw new Error("Invalid mixer meter stamp");
  if (tracks.length > MIXER_METER_MAX_TRACKS || [...tracks].some(track => !isMixerMeterTrack(track))) {
    throw new Error("Invalid mixer meter track selection");
  }
  const raw = await invoke<unknown>("mixer_meter", { generation, revision, tracks });
  return decodeMixerMeter(raw, request);
}

/** Both peaks must come from the requested editor lease and the same unread interval. */
export function decodeMixerInsertMeter(raw: unknown, request: MixerInsertMeterRequest): MixerInsertMeterCapture | null {
  if (!request.active || !record(raw)) return null;
  const { generation, revision, track, insert } = request;
  if (raw.generation !== generation || raw.revision !== revision
    || raw.track !== track || raw.insert !== insert) return null;
  const lease = decodeU64(raw.lease);
  const mixRevision = decodeU64(raw.mixRevision);
  const frames = decodeU64(raw.frames);
  const before = decodeStereoPeak(raw.before);
  const after = decodeStereoPeak(raw.after);
  if (lease !== request.lease || lease === 0n || mixRevision === null || frames === null || frames === 0n
    || before === null || after === null) return null;
  return { generation, revision, track, insert, lease, mixRevision, frames, before, after };
}

export async function requestMixerInsertMeter(request: MixerInsertMeterRequest): Promise<MixerInsertMeterCapture | null> {
  const { generation, revision, track, insert, lease, active } = request;
  if (!isSafeCounter(generation) || !isSafeCounter(revision)
    || !isSafeCounter(track) || track > MAX_U32
    || !isSafeCounter(insert) || insert === 0 || insert > MAX_U32
    || typeof lease !== "bigint" || lease <= 0n || lease > MAX_U64 || typeof active !== "boolean") {
    throw new Error("Invalid mixer insert meter request");
  }
  const raw = await invoke<unknown>("mixer_insert_meter", {
    generation, revision, track, insert, lease: lease.toString(), active,
  });
  return decodeMixerInsertMeter(raw, request);
}
