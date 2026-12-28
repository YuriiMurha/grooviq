import { useEffect, useState } from "react";
import { registerGestureCancellation } from "./pending";
import type { Gesture } from "../devices/paramGestures";

export const ADJUSTMENT_PAUSE_MS = 300;

/** Key release separates deliberate taps. Only arm the pause once repeats start,
 * since the OS may wait longer than 300 ms before the first repeat. */
export class KeyAdjustment {
  private press?: { key: string; gesture: Gesture; value: number };
  private timer?: ReturnType<typeof setTimeout>;

  current(key: string, value: number) {
    return this.press?.key === key && this.press.gesture.alive() ? this.press.value : value;
  }

  input(key: string, repeat: boolean, value: number, begin: () => Gesture) {
    if (this.press && (!repeat || this.press.key !== key)) this.release(this.press.key);
    if (repeat && !this.press) return;
    const press = this.press ??= { key, gesture: begin(), value };
    if (!press.gesture.input(value)) {
      this.cancel();
      return;
    }
    press.value = value;
    if (repeat) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.release(key), ADJUSTMENT_PAUSE_MS);
    }
  }

  release(key: string) {
    const press = this.press;
    if (press?.key !== key) return;
    clearTimeout(this.timer);
    this.press = undefined;
    press.gesture.commit(press.value);
  }

  cancel = () => {
    clearTimeout(this.timer);
    const press = this.press;
    this.press = undefined;
    press?.gesture.cancel();
  };
}

export function useKeyAdjustment() {
  const [keys] = useState(() => new KeyAdjustment());
  useEffect(() => {
    const stop = registerGestureCancellation(keys.cancel);
    return () => { stop(); keys.cancel(); };
  }, [keys]);
  return keys;
}
