import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SamplerAction } from "../../api/sampler";
import { ConfirmDialog } from "../../project/ConfirmDialog";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";
import type { useSamplerCommands } from "../useDeviceParams";
import { blockState, reduceBlocks, type BlockGesture, type BlockResult, type BlockSound } from "./blocks";

type Approval = { ticket: string; affectedNotes: number; action: SamplerAction };

export function useCuts(sound: BlockSound, channel: number, command: ReturnType<typeof useSamplerCommands>,
  onError: (message: string) => void, disabled: boolean) {
  const { stamp } = sound;
  const [pending, setPending] = useState<Approval | "sending" | null>(null);
  const version = useRef(0);
  useLayoutEffect(() => {
    const reset = () => { version.current++; setPending(null); };
    const off = onProjectReplacing(reset);
    return () => { off(); reset(); };
  }, [stamp]);

  const target = { channel, stamp };
  async function submit(action: SamplerAction, answer?: { ticket: string; decision: "confirm" | "discard" }) {
    if (pending === "sending" || isProjectReplacing()) return;
    const id = ++version.current;
    setPending("sending");
    const reply = await command(answer ? { kind: "apply", target, ...answer } : { kind: "edit", action, target });
    if (id !== version.current) return;
    const result = reply?.result;
    if (result?.kind === "refused") onError(result.message);
    setPending(result?.kind === "planned" ? { action, ticket: result.ticket, affectedNotes: result.affectedNotes } : null);
  }

  function send({ commands, blocked }: BlockResult) {
    if (pending || disabled || isProjectReplacing()) return;
    if (blocked === "capacity") return onError("This cut would exceed 64 slices.");
    if (blocked === "boundaries") return onError("There’s no room for a cut at this spacing.");
    const edit = commands[0];
    if (!edit || edit.stamp !== stamp) return;
    const change = edit.change;
    if (change.type === "recut") void submit({ kind: "recut", starts: change.starts });
    if (change.type === "triggers") void submit({ kind: "triggers", frames: change.frames });
  }

  function question() {
    if (!pending || pending === "sending") return null;
    const { ticket, action, affectedNotes: n } = pending;
    const first = action.kind === "recut" && sound.slices.length === 1;
    const whole = action.kind === "recut" && action.starts.length === 1;
    const cancel = () => void submit(action, { ticket, decision: "discard" });
    const effect = first ? "switch to Slices and Mono" : whole ? "play the whole sound" : "change which slices play";
    return createPortal(<ConfirmDialog title={first ? "Play slices?" : whole ? "Play the whole sound?" : "Change slices?"}
      message={`This will ${effect} for ${n} ${n === 1 ? "note" : "notes"}. The notes stay in their patterns.`}
      actions={[
        { label: "Cancel", primary: true, hint: "Keep the current cuts.", onSelect: cancel },
        ...first ? [{ label: "Keep current mode", hint: "Cut without changing how keys play.",
          onSelect: () => void submit({ kind: "recutAs", starts: action.starts, mode: { kind: "whole" } }) }] : [],
        { label: first ? "Play slices" : whole ? "Play whole" : "Apply cuts", hint: "Use these cuts in all patterns.",
          onSelect: () => void submit(action, { ticket, decision: "confirm" }) },
      ]} onDismiss={cancel} />, document.body);
  }

  return { busy: !!pending || disabled, question: question(), send,
    act: (gesture: BlockGesture) => send(reduceBlocks(blockState(sound), gesture)) };
}
