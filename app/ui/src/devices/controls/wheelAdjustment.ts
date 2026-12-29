import { ADJUSTMENT_PAUSE_MS } from "../../project/keyAdjustment";
import { registerAdjustment } from "../../project/pending";
import type { Gesture } from "../paramGestures";
import { wheelValue, type ParamRange } from "./paramDrag";

/** Accumulate from the latest preview, even if a render has not caught up yet. */
export class WheelAdjustment {
  private turn?: { gesture: Gesture; value: number; unregister: () => void };
  private timer?: ReturnType<typeof setTimeout>;

  input(param: ParamRange, value: number, delta: number, fine: boolean, begin: () => Gesture) {
    // A preset, cancellation or handoff to a drag can retire the gesture early.
    if (this.turn && !this.turn.gesture.alive()) this.take();
    const current = this.turn?.value ?? value;
    const next = wheelValue(param, current, delta, fine);
    if (current === next) return;
    const turn = this.turn ??= { gesture: begin(), value, unregister: registerAdjustment(this.finish, this.cancel) };
    if (!turn.gesture.input(next)) return this.cancel();
    turn.value = next;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.finish, ADJUSTMENT_PAUSE_MS);
  }

  private take() {
    const turn = this.turn;
    this.turn = undefined;
    clearTimeout(this.timer);
    turn?.unregister();
    return turn;
  }

  finish = () => {
    const turn = this.take();
    if (turn?.gesture.alive()) turn.gesture.commit(turn.value);
  };

  cancel = () => {
    const turn = this.take();
    if (!turn?.gesture.alive()) return false;
    turn.gesture.cancel();
    return true;
  };
}
