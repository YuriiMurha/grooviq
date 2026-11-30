import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  onCommitBank: (bank: FattenerBank) => void,
) {
  const scope = useMemo(
    () => ({ generation, revision, track, insert, active, amount, colour, pending }),
    [generation, revision, track, insert, active, amount, colour, pending],
  );
  const commitBank = useLatest(onCommitBank);
  const gesture = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<{ scope: typeof scope; bank: FattenerBank } | null>(null);

  // Late pointer and wheel events were captured against the old bank or mixer stamp.
  useLayoutEffect(() => () => { gesture.current = null; }, [scope]);
  useEffect(() => {
    const blur = () => gesture.current?.cancel();
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, []);

  const cancel = () => {
    if (!gesture.current) return false;
    gesture.current.cancel();
    return true;
  };

  const control = (index: 0 | 1): ParamControl => {
    const bankWith = (value: number): FattenerBank => index === 0 ? [value, colour] : [amount, value];
    const stored = index === 0 ? amount : colour;
    const set = (value: number) => {
      if (pending) return;
      cancel();
      if (value !== stored) commitBank.current(bankWith(value));
    };
    return {
      set,
      begin: () => {
        if (pending) return DEAD_GESTURE;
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

  const bank: FattenerBank = preview?.scope === scope ? preview.bank : [amount, colour];
  return { bank, control, cancel };
}
