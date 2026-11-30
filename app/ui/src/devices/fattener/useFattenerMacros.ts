import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { registerGestureCancellation } from "../../project/pending";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";
import { useLatest, type ParamControl } from "../controls/gesture";
import { DEAD_GESTURE, type Gesture } from "../paramGestures";
import type { FattenerBank } from "./fattenerModel";

type Scope = {
  generation: number;
  revision: number;
  track: number;
  insert: number;
  active: boolean;
};

export function useFattenerMacros(
  { generation, revision, track, insert, active }: Scope,
  [amount, colour]: FattenerBank,
  pending: boolean,
  onCommitBank: (bank: FattenerBank) => Promise<boolean>,
) {
  const checked = useMemo(
    () => ({ generation, revision, track, insert, active, amount, colour }),
    [generation, revision, track, insert, active, amount, colour],
  );
  const scope = useMemo(() => ({ checked, pending }), [checked, pending]);
  const commitBank = useLatest(onCommitBank);
  const gesture = useRef<Gesture | null>(null);
  const request = useRef<object | null>(null);
  const [preview, setPreview] = useState<{ scope: typeof scope; bank: FattenerBank } | null>(null);
  const [submitted, setSubmitted] = useState<{ checked: typeof checked; bank: FattenerBank } | null>(null);
  const [writing, setWriting] = useState(false);
  const locked = pending || writing;

  // Pending retires a gesture. A committed display survives pending until checked readback.
  if (submitted && (submitted.checked !== checked || !locked)) setSubmitted(null);
  useLayoutEffect(() => () => { gesture.current = null; }, [scope]);
  useLayoutEffect(() => {
    const cancel = () => gesture.current?.cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !gesture.current?.alive()) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape, true);
    const offTransition = registerGestureCancellation(cancel);
    const offReplacement = onProjectReplacing(cancel);
    return () => {
      gesture.current = null;
      request.current = null;
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
      offTransition();
      offReplacement();
    };
  }, []);

  const cancel = () => gesture.current?.cancel();
  const blocked = () => pending || request.current !== null || isProjectReplacing();

  async function submit(bank: FattenerBank) {
    const token = {};
    request.current = token;
    setSubmitted({ checked, bank });
    setWriting(true);
    let accepted = false;
    try {
      accepted = await commitBank.current(bank);
    } catch {
      // The host owns error feedback. A rejected bank must disappear from the preview.
    } finally {
      if (request.current === token) {
        request.current = null;
        if (!accepted) setSubmitted(null);
        setWriting(false);
      }
    }
  }

  const control = (index: 0 | 1): ParamControl => {
    const bankWith = (value: number): FattenerBank => index === 0 ? [value, colour] : [amount, value];
    const stored = index === 0 ? amount : colour;
    const set = (value: number) => {
      if (blocked()) return;
      cancel();
      if (value !== stored) void submit(bankWith(value));
    };
    return {
      set,
      begin: () => {
        if (blocked()) return DEAD_GESTURE;
        cancel();
        const next: Gesture = {
          alive: () => gesture.current === next,
          input(value) {
            if (!next.alive()) return false;
            setPreview({ scope, bank: bankWith(value) });
            return true;
          },
          commit(value) {
            if (next.alive()) set(value);
          },
          cancel() {
            if (!next.alive()) return;
            gesture.current = null;
            setPreview(null);
          },
        };
        gesture.current = next;
        return next;
      },
    };
  };

  const bank: FattenerBank = preview?.scope === scope ? preview.bank
    : submitted?.checked === checked && locked ? submitted.bank : [amount, colour];
  return { bank, control, cancel, locked };
}
