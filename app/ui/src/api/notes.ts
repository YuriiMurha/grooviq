import type { PatternStamp } from "./patterns";
import { invoke } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { invokeCommand, listenEvent } from "./ipc";
import type { NotesEdit as NotesEditRequest, RecordingStopped } from "./generated/contract";

// The pattern's notes and the live keyboard (app/src-tauri project_cmds.rs, Task 7). Notes come
// as one binary buffer (wire format v1) and change by id through `notesEdit`.

/** One binary GQN1 note. The byte format owns these fields and always supplies them. */
export interface WireNote {
  id: number;
  channel: number;
  tick: number;
  length: number;
  velocity: number;
  key: number;
  slide: boolean;
}

export type { MidiInputView as MidiInput, NewNote, NotesAck, RecordingStopped } from "./generated/contract";
/** The editor always supplies the three operation lists and complete update notes. */
export type NotesEdit = Omit<Required<NotesEditRequest>, "update"> & { update: WireNote[] };

/** "GQN1", little-endian. */
export const NOTES_MAGIC = 0x314e5147;
const HEADER_BYTES = 16;
const NOTE_BYTES = 24;
const FLAG_SLIDE = 1;

/** Reads a wire format v1 buffer. Throws on a buffer that is not one. */
export function decodeNotes(buf: ArrayBuffer): { revision: number; notes: WireNote[] } {
  if (buf.byteLength < HEADER_BYTES) throw new Error(`The notes buffer is too short (${buf.byteLength} bytes).`);
  const v = new DataView(buf);
  if (v.getUint32(0, true) !== NOTES_MAGIC) throw new Error("This is not a notes buffer (wrong magic).");
  const revision = v.getUint32(4, true);
  const count = v.getUint32(8, true);
  if (buf.byteLength !== HEADER_BYTES + count * NOTE_BYTES) {
    throw new Error(`The notes buffer should hold ${count} notes but is ${buf.byteLength} bytes long.`);
  }
  const notes: WireNote[] = new Array(count);
  for (let i = 0, o = HEADER_BYTES; i < count; i++, o += NOTE_BYTES) {
    notes[i] = {
      id: v.getUint32(o, true),
      channel: v.getUint32(o + 4, true),
      tick: v.getUint32(o + 8, true),
      length: v.getUint32(o + 12, true),
      velocity: v.getFloat32(o + 16, true),
      key: v.getUint8(o + 20),
      slide: (v.getUint8(o + 21) & FLAG_SLIDE) !== 0,
    };
  }
  return { revision, notes };
}

/** Writes a wire format v1 buffer, notes sorted by (tick, channel, id) as the engine sends them.
 * For tests and fakes: the UI never sends notes this way. */
export function encodeNotes(revision: number, notes: WireNote[]): ArrayBuffer {
  const sorted = [...notes].sort((a, b) => a.tick - b.tick || a.channel - b.channel || a.id - b.id);
  const buf = new ArrayBuffer(HEADER_BYTES + sorted.length * NOTE_BYTES);
  const v = new DataView(buf);
  v.setUint32(0, NOTES_MAGIC, true);
  v.setUint32(4, revision, true);
  v.setUint32(8, sorted.length, true);
  sorted.forEach((n, i) => {
    const o = HEADER_BYTES + i * NOTE_BYTES;
    v.setUint32(o, n.id, true);
    v.setUint32(o + 4, n.channel, true);
    v.setUint32(o + 8, n.tick, true);
    v.setUint32(o + 12, n.length, true);
    v.setFloat32(o + 16, n.velocity, true);
    v.setUint8(o + 20, n.key);
    v.setUint8(o + 21, n.slide ? FLAG_SLIDE : 0);
  });
  return buf;
}

/** The basic synth's factory presets (`grooviq_dsp::synth::PRESETS`), "Init" first. */
export const SYNTH_PRESETS = [
  "Init",
  "808 Glide",
  "Sub Bass",
  "Reese",
  "Bell Keys",
  "Dark Pad",
  "Pluck",
  "Trap Lead",
] as const;
export type SynthPreset = (typeof SYNTH_PRESETS)[number];

/** The velocity of a note played from the typing keyboard. */
export const TYPING_VELOCITY = 0.8;

export const patternNotes = async () => decodeNotes(await invoke<ArrayBuffer>("pattern_notes"));
export const notesEdit = (edit: NotesEdit) => invokeCommand("notes_edit", { edit });
/** Takes back the last note change (a note edit, a step edit or a recorded take) of the project of
 * `generation`; `null` when there is none. The ack always asks for a reload. */
export const notesUndo = (stamp: PatternStamp) => invokeCommand("notes_undo", { stamp });
/** Makes the last undone note change of the project of `generation` again; `null` when there is
 * none. */
export const notesRedo = (stamp: PatternStamp) => invokeCommand("notes_redo", { stamp });
/** Adds a synth channel named after the preset. */
export const channelAddSynth = (preset: string, generation: number) =>
  invokeCommand("channel_add_synth", { preset, generation });
/** Starts a note on a channel now (typing keyboard, roll keys, a synth row's preview): the press,
 * which its release names. Only from a key or a click. */
export function channelNoteOn(channel: number, key: number, velocity: number): Promise<number>;
export function channelNoteOn(channel: number, key: number, velocity: number): Promise<number | null> {
  return invokeCommand("channel_note", { channel, key, velocity, on: true });
}
/** Releases the press `press` of `key` on `channel` (only that note ends). */
export function channelNoteOff(channel: number, key: number, press: number): Promise<null>;
export function channelNoteOff(channel: number, key: number, press: number): Promise<number | null> {
  return invokeCommand("channel_note", { channel, key, velocity: 0, on: false, press });
}
/** Sets a parameter in the engine only, while a control moves; the project changes on commit. */
export const channelParamLive = (channel: number, param: string, value: number) =>
  invokeCommand("channel_param_live", { channel, param, value });
/** The channel a MIDI keyboard plays (`null`: none). */
export const channelSelect = (channel: number | null) => invokeCommand("channel_select", { channel });
/** `points` (min, max) f32 pairs of the channel's sample, little-endian. */
export const channelWaveform = (channel: number, points: number) =>
  invoke<ArrayBuffer>("channel_waveform", { channel, points });
export const recordSet = (on: boolean) => invokeCommand("record_set", { on });
export const metronomeSet = (on: boolean) => invokeCommand("metronome_set", { on });

/** The MIDI keyboards plugged in now, with whether each plays. */
export const midiInputs = () => invokeCommand("midi_inputs");
/** Switches a MIDI keyboard on or off; the shell remembers it by opaque ID. */
export const midiSetEnabled = (id: string, enabled: boolean) => invokeCommand("midi_set_enabled", { id, enabled });

/** A keyboard was plugged in or out, or switched on or off: ask `midiInputs` again. */
export function onMidiInputsChanged(handler: () => void): Promise<UnlistenFn> {
  return listenEvent("midi-inputs-changed", () => handler());
}

export function onRecordingStopped(handler: (stopped: RecordingStopped) => void): Promise<UnlistenFn> {
  return listenEvent("recording-stopped", (e) => handler(e.payload));
}

/** The notes changed outside an edit the UI made (recording, ...): the new revision. */
export function onNotesChanged(handler: (revision: number) => void): Promise<UnlistenFn> {
  return listenEvent("notes-changed", (e) => handler(e.payload));
}
