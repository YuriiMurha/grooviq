import type { DelayReply } from "../api/generated/contract";
import { hasPendingInput, observePendingInput } from "../project/pending";
import type { MixerBinding } from "./mixerBinding";

type Line = { nodeId: string; slotId: string; label: string; time: string };
const ms = (tenths: number) => (tenths / 10).toFixed(1) + " ms";

export function explainDelay(binding: MixerBinding, reply: DelayReply) {
  const { delay, sampleRate, generation } = reply;
  // Keep the last reading across unrelated edits. Resolve every slot against the current mix.
  if (binding.stamp.generation !== generation) return null;
  const tenths = (frames: number) => Math.round(frames * 10000 / sampleRate);
  const total = tenths(delay.masterFrames);
  if (!total) return null;

  const strips = new Map([binding.props.master, ...binding.props.tracks].map(t => [binding.resolveTrack(t.id), t]));
  const tracks = new Map(delay.tracks.map(t => [t.track, t]));
  const ties = new Set<number>();
  const path = new Set<number>();
  const lines: Line[] = [];
  let waits = false;
  let owner = "";
  let frames = delay.masterFrames;
  let row = tracks.get(0);
  while (row && !path.has(row.track)) {
    path.add(row.track);
    const strip = strips.get(row.track);
    if (!strip) return null;
    let next: number | undefined;
    // At a late side input the earlier effects on this strip no longer set the total.
    for (const stage of [...row.stages].reverse()) {
      if (!stage.critical) break;
      if (stage.effectFrames) {
        const slot = strip.inserts.find(s => s.id === binding.slotKey(stage.insert));
        if (!slot) return null;
        // Round the boundaries so the displayed parts add up even at 44.1 kHz.
        const time = ms(tenths(frames) - tenths(frames - stage.effectFrames));
        frames -= stage.effectFrames;
        owner = strip.name;
        const label = strip.name + " · " + slot.name + (slot.active ? "" : " (bypassed)");
        lines.push({ nodeId: strip.id, slotId: slot.id, label, time });
      }
      for (const detector of stage.detectors) {
        if (!detector.critical) continue;
        if (stage.waitFrames && next === undefined) next = detector.from;
        else ties.add(detector.from);
      }
      if (stage.waitFrames) {
        waits = true;
        break;
      }
    }
    if (next === undefined) {
      for (const { source, critical, waitFrames } of row.inputs) {
        if (waitFrames) waits = true;
        if (!critical) continue;
        const from = "main" in source ? source.main : "send" in source ? source.send.from : undefined;
        if (from === undefined) continue;
        if (next === undefined) next = from;
        else ties.add(from);
      }
    }
    row = next === undefined ? undefined : tracks.get(next);
  }
  if (frames || !lines.length) return null;
  const other = [...ties].find(id => !path.has(id));
  const tie = other === undefined ? undefined : strips.get(other)?.name;
  const notes = [];
  if (tie) notes.push(tie + " takes just as long.");
  if (waits) notes.push("The other tracks wait for " + owner + ".");
  return { total: ms(total), lines: lines.reverse(), notes };
}

// Shared across mixer remounts. Replacing a request retires even an in-flight reply.
export function delayReader(read: () => Promise<DelayReply>) {
  type Receive = (reply: DelayReply | null) => void;
  let latest: Receive | undefined;
  let busy = false;
  async function pump() {
    if (busy || !latest || hasPendingInput()) return;
    busy = true;
    const receive = latest;
    const reply = await read().catch(() => null);
    busy = false;
    if (latest === receive) {
      latest = undefined;
      receive(reply);
    } else void pump();
  }
  return (receive: Receive) => {
    latest = receive;
    const off = observePendingInput(pump);
    void pump();
    return () => {
      off();
      if (latest === receive) latest = undefined;
    };
  };
}
