import { useLayoutEffect, useRef, useState } from "react";
import type { SamplerView } from "../../api/sampler";
import { registerGestureCancellation, trackPendingInput } from "../../project/pending";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";
import { DEAD_GESTURE, type Gesture } from "../paramGestures";
import type { useSamplerCommands } from "../useDeviceParams";
import type { FrameRange } from "./blockView";

type Decision = { ticket: string; affectedNotes: number };
type Preview = { stamp: string; range: FrameRange; waiting: boolean; question?: Decision };

export function useRecipeTrim(view: SamplerView | null | undefined, command: ReturnType<typeof useSamplerCommands>,
  onError: (message: string) => void) {
  const stamp = view?.trim.stamp;
  const [preview, show] = useState<Preview | null>(null);
  const draft = stamp && preview?.stamp === stamp ? preview : null;
  const active = useRef<Gesture | null>(null);
  const sequence = useRef(0);

  const cancel = () => active.current?.cancel();
  useLayoutEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !active.current) return;
      e.stopPropagation();
      e.preventDefault();
      cancel();
    };
    const reset = () => {
      sequence.current++;
      cancel();
      show(null);
    };
    const off = registerGestureCancellation(cancel);
    const replace = onProjectReplacing(reset);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      off();
      replace();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      reset();
    };
  }, [stamp]);

  async function submit(range: FrameRange, decision?: "confirm" | "discard") {
    if (!stamp || !view || isProjectReplacing()) return;
    const target = { channel: view.channel, stamp };
    const id = ++sequence.current;
    show({ stamp, range, waiting: true });
    const reply = await command(decision && draft?.question
      ? { kind: "apply", target, ticket: draft.question.ticket, decision }
      : { kind: "edit", target, action: { kind: "trim", ...range } });
    if (id !== sequence.current) return;
    const result = reply?.result;
    if (result?.kind === "refused") onError(result.message);
    show(result?.kind === "planned" ? { stamp, range, waiting: true, question: result } : null);
  }

  function begin(edge: "start" | "end"): Gesture {
    const frames = view?.trim.frames, recipe = view?.recipe;
    if (!frames || !stamp || !recipe || draft?.waiting || isProjectReplacing()) return DEAD_GESTURE;
    cancel();
    const range = (v: number) => ({ start: recipe.start, end: recipe.end, [edge]: Math.round(v * frames) });
    const stop = () => {
      if (active.current !== gesture) return false;
      active.current = null;
      trackPendingInput(gesture, false);
      show(null);
      return true;
    };
    const gesture: Gesture = {
      alive: () => active.current === gesture,
      input(v) {
        if (!gesture.alive()) return false;
        trackPendingInput(gesture, true);
        show({ stamp, range: range(v), waiting: false });
        return true;
      },
      commit(v) {
        const next = range(v);
        if (stop() && recipe[edge] !== next[edge]) void submit(next);
      },
      cancel: stop,
    };
    active.current = gesture;
    return gesture;
  }
  return {
    begin, cancel, busy: !!draft?.waiting, range: draft?.range ?? view?.recipe,
    question: draft?.question,
    answer: (yes: boolean) => { if (draft?.question) void submit(draft.range, yes ? "confirm" : "discard"); },
  };
}
