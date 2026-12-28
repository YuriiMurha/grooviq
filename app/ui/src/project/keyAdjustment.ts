import { useEffect, useState } from "react";
import { registerAdjustment } from "./pending";
import type { Gesture } from "../devices/paramGestures";

export const ADJUSTMENT_PAUSE_MS = 300;

export const modifiedKey = (event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey">) =>
  event.metaKey || event.ctrlKey || event.altKey;

/** Key release separates deliberate taps. Only arm the pause once repeats start,
 * since the OS may wait longer than 300 ms before the first repeat. */
export class KeyAdjustment {
  private press?: { key: string; gesture: Gesture; value: number };
  private timer?: ReturnType<typeof setTimeout>;
  private unregister?: () => void;

  private keyup = (event: KeyboardEvent) => this.release(event.key);

  current(key: string, value: number) {
    return this.press?.key === key && this.press.gesture.alive() ? this.press.value : value;
  }

  input(key: string, repeat: boolean, value: number, begin: () => Gesture) {
    if (this.press && (!repeat || this.press.key !== key)) this.release(this.press.key);
    if (repeat && !this.press) return;
    if (!this.press) {
      this.press = { key, gesture: begin(), value };
      this.unregister = registerAdjustment(this.finish, this.cancel);
      if (typeof window !== "undefined") window.addEventListener("keyup", this.keyup, true);
    }
    const press = this.press;
    if (!press.gesture.input(value)) {
      this.cancel();
      return;
    }
    press.value = value;
    if (repeat) {
      clearTimeout(this.timer);
      this.timer = setTimeout(this.finish, ADJUSTMENT_PAUSE_MS);
    }
  }

  release(key: string) {
    // macOS may suppress the original keyup when Command is held.
    if (key === this.press?.key || key === "Meta") this.finish();
  }

  private take() {
    const press = this.press;
    if (!press) return;
    this.press = undefined;
    clearTimeout(this.timer);
    this.unregister?.();
    this.unregister = undefined;
    if (typeof window !== "undefined") window.removeEventListener("keyup", this.keyup, true);
    return press;
  }

  finish = () => {
    const press = this.take();
    if (press) press.gesture.commit(press.value);
  };

  cancel = () => { this.take()?.gesture.cancel(); };
}

export function useKeyAdjustment() {
  const [keys] = useState(() => new KeyAdjustment());
  useEffect(() => keys.cancel, [keys]);
  return keys;
}
