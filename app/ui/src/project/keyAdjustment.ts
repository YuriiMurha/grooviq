import { useEffect, useState } from "react";
import { registerAdjustment } from "./pending";
import type { Gesture } from "../devices/paramGestures";

export const ADJUSTMENT_PAUSE_MS = 300;

export const modifiedKey = (event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey">) =>
  event.metaKey || event.ctrlKey || event.altKey;

/** Key release separates deliberate taps. Only arm the pause once repeats start,
 * since the OS may wait longer than 300 ms before the first repeat. */
export class KeyAdjustment {
  // A pause stores the edit, but the same physical key may repeat more slowly.
  private held?: string;
  private committing = false;
  private press?: { gesture: Gesture; value: number };
  private timer?: ReturnType<typeof setTimeout>;
  private unregister?: () => void;

  private keyup = (event: KeyboardEvent) => this.release(event.key);

  current(key: string, value: number) {
    return this.held === key && this.press?.gesture.alive() ? this.press.value : value;
  }

  input(key: string, repeat: boolean, value: number, begin: () => Gesture) {
    if (this.held && (!repeat || this.held !== key)) this.finish();
    if (repeat && !this.held) return;
    if (!this.held) {
      this.held = key;
      this.unregister = registerAdjustment(this.finish, this.cancel);
      if (typeof window !== "undefined") window.addEventListener("keyup", this.keyup, true);
    }
    const press = this.press ??= { gesture: begin(), value };
    if (!press.gesture.input(value)) {
      this.cancel();
      return;
    }
    press.value = value;
    if (repeat) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.store(), ADJUSTMENT_PAUSE_MS);
    }
  }

  release(key: string) {
    // macOS may suppress the original keyup when Command is held.
    if (key === this.held || key === "Meta") this.finish();
  }

  private store() {
    const press = this.press;
    this.press = undefined;
    if (!press) return;
    if (!press.gesture.alive()) return this.end();
    // A clip slider starts a project transition synchronously inside commit.
    // Its own finish/cancel callbacks must leave the physical key held.
    this.committing = true;
    try {
      press.gesture.commit(press.value);
    } finally {
      this.committing = false;
    }
  }

  private end() {
    if (!this.held) return;
    this.held = undefined;
    clearTimeout(this.timer);
    this.unregister?.();
    this.unregister = undefined;
    if (typeof window !== "undefined") window.removeEventListener("keyup", this.keyup, { capture: true });
  }

  finish = () => {
    if (this.committing) return;
    this.end();
    this.store();
  };

  cancel = () => {
    if (this.committing) return false;
    this.end();
    const press = this.press;
    this.press = undefined;
    if (!press?.gesture.alive()) return false;
    press.gesture.cancel();
    return true;
  };
}

export function useKeyAdjustment() {
  const [keys] = useState(() => new KeyAdjustment());
  useEffect(() => () => { keys.cancel(); }, [keys]);
  return keys;
}
