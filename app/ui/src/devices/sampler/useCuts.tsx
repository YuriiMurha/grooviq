import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SamplerAction, SamplerTarget, SamplerView } from "../../api/sampler";
import { ConfirmDialog } from "../../project/ConfirmDialog";
import { ReplaceOne } from "./ReplaceOne";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";
import type { useSamplerCommands } from "../useDeviceParams";
import { blockState, previewShape, reduceBlocks, type BlockGesture, type BlockResult, type BlockSound } from "./blocks";
import { blockSound, sourceIdentity } from "./blockView";

type Approval = { ticket: string; affectedNotes: number; action: SamplerAction };
type Question = { target: SamplerTarget } & (Approval | NonNullable<BlockResult["assignment"]>);
export type SliceIntent = { gesture: BlockGesture; selected?: string; all?: boolean };

export function useCuts(sound: BlockSound, channel: number, command: ReturnType<typeof useSamplerCommands>,
  onError: (message: string) => void, disabled: boolean) {
  const [pending, setPending] = useState<Question | null>(null);
  const [waiting, retain] = useState<SliceIntent[]>([]);
  const picture = useMemo(() => waiting.reduce((shown, { gesture, selected, all }) =>
    selected ? previewShape(shown, selected, !!all, gesture) : shown, sound), [waiting, sound]);
  const [tightened, mark] = useState<string>();
  const source = sourceIdentity(sound.stamp);
  const version = useRef(0);
  useLayoutEffect(() => {
    const reset = () => { version.current++; setPending(null); retain([]); mark(undefined); };
    const off = onProjectReplacing(reset);
    return () => { off(); reset(); };
  }, [source]);

  function ask(question: Question) {
    // Retire presses queued before this question. Another Plan replaces its ticket.
    version.current++;
    retain([]);
    setPending(question);
  }

  async function submit(target: SamplerTarget, action: SamplerAction | ((view: SamplerView) => SamplerAction | null),
    answer?: { ticket: string; decision: "confirm" | "discard" }, onPublished?: () => void) {
    if (isProjectReplacing()) return;
    if (pending) setPending(null);
    const id = version.current;
    const current = () => id === version.current;
    const reply = await command(answer ? { kind: "apply", target, ...answer } : {
      kind: "edit", target, action, current, onPublished,
      ask: (target, action, ticket, affectedNotes) => ask({ target, action, ticket, affectedNotes }),
    });
    if (current() && reply?.result.kind === "refused") onError(reply.result.message);
    if (current()) return reply;
  }

  function act(gesture: BlockGesture, selected?: string, all = false) {
    if (disabled || pending) return;
    const intent = { gesture, selected, all };
    retain(list => [...list, intent]);
    let active = true;
    const retire = () => {
      if (active) retain(list => list.filter(item => item !== intent));
      active = false;
    };
    const refuse = (message: string) => { onError(message); return null; };
    return submit({ channel, stamp: sound.stamp }, view => {
      const latest = blockSound(view);
      if (!latest || view.channel !== channel || sourceIdentity(latest.stamp) !== sourceIdentity(sound.stamp)) {
        return refuse("The sound changed before this edit could be applied.");
      }
      const state = blockState(latest);
      state.all = all;
      if (selected !== undefined) {
        if (!latest.slices.some(s => s.id === selected)) return refuse("That slice no longer exists.");
        state.selected = selected;
      }
      const { commands, blocked, assignment } = reduceBlocks(state, gesture);
      if (blocked === "capacity") return refuse("This cut would exceed 64 slices.");
      if (blocked === "boundaries") return refuse("There’s no room for a cut at this spacing.");
      if (assignment) ask({ target: { channel, stamp: latest.stamp }, ...assignment });
      const change = commands[0]?.change;
      if (change?.type === "recut") return { kind: "recut", starts: change.starts };
      if (change?.type === "triggers") return { kind: "triggers", frames: change.frames };
      if (change?.type === "settings") return { kind: "settings", values: change.values.map(({ id, ...s }) => ({ slice: id, ...s })) };
      if (change?.type === "playback") {
        const { playback } = change;
        return { kind: "playback", mode: playback.mode === "one" ? { kind: "one", slice: playback.id } : { kind: playback.mode } };
      }
      return null;
    }, undefined, retire).then(reply => {
      if (gesture.type === "tighten" && reply?.state && (reply.result.kind === "applied" || reply.result.kind === "current")) {
        mark(reply.state.trim.stamp);
      }
    }).finally(retire);
  }

  let question = null;
  if (pending && "choices" in pending) {
    question = createPortal(<ReplaceOne choices={pending.choices} preferred={pending.preferred} cancel={() => setPending(null)}
      pick={slice => void submit(pending.target, { kind: "recutAs", starts: [...pending.starts], mode: { kind: "one", slice } })} />, document.body);
  } else if (pending) {
    const { ticket, target, action, affectedNotes: n } = pending;
    const first = action.kind === "recut" && sound.slices.length === 1;
    const whole = action.kind === "recut" && action.starts.length === 1;
    const mode = action.kind === "playback";
    const cancel = () => void submit(target, action, { ticket, decision: "discard" });
    const effect = first ? "switch to Slices and Mono" : whole ? "play the whole sound" : "change which slices play";
    question = createPortal(<ConfirmDialog title={mode ? "Change how keys play?" : first ? "Play slices?" : whole ? "Play the whole sound?" : "Change slices?"}
      message={`This will ${effect} for ${n} ${n === 1 ? "note" : "notes"}. The notes stay in their patterns.`}
      actions={[
        { label: "Cancel", primary: true, hint: "Keep the current cuts.", onSelect: cancel },
        ...first ? [{ label: "Keep current mode", hint: "Cut without changing how keys play.",
          onSelect: () => void submit(target, { kind: "recutAs", starts: action.starts, mode: { kind: "whole" } }) }] : [],
        { label: mode ? "Change mode" : first ? "Play slices" : whole ? "Play whole" : "Apply cuts",
          hint: mode ? "Use this key mode in all patterns." : "Use these cuts in all patterns.",
          onSelect: () => void submit(target, action, { ticket, decision: "confirm" }) },
      ]} onDismiss={cancel} />, document.body);
  }
  return { busy: !!pending || disabled, question, act, picture, waiting, tightened: tightened === sound.stamp };
}
