import { useEffect, useRef } from "react";
import { CLIPPED_LEVEL, type MeterHistory } from "./history";

/** The two-bar master meter. React mounts the bars, and live history drives their display. */
export function Meter({ history }: { history: MeterHistory }) {
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf: number | null = null;
    let wake: { timer: number; deadline: number } | null = null;
    let shown: readonly [number, number] | null = null;
    const bars = [left.current, right.current];

    const cancelWake = () => {
      if (wake) window.clearTimeout(wake.timer);
      wake = null;
    };
    const armDeadline = (now: number) => {
      const deadline = history.nextDisplayChange();
      if (deadline === Infinity) {
        cancelWake();
        return;
      }
      // Equal peaks can keep extending expiry. Let an earlier timer check once at its deadline.
      if (wake && wake.deadline <= deadline) return;
      cancelWake();
      wake = {
        deadline,
        timer: window.setTimeout(() => {
          wake = null;
          update();
        }, Math.ceil(deadline - now)),
      };
    };
    const draw = () => {
      raf = null;
      const now = performance.now();
      const next = history.readDisplay(now);
      bars.forEach((bar, index) => {
        if (!bar) return;
        const level = next[index];
        const previous = shown?.[index];
        const length = Math.min(1, level);
        if (previous === undefined || Math.min(1, previous) !== length) {
          bar.style.transform = `scaleX(${length})`;
        }
        const clipped = level === CLIPPED_LEVEL;
        if (previous === undefined || (previous === CLIPPED_LEVEL) !== clipped) {
          bar.classList.toggle("clip", clipped);
        }
      });
      shown = next;
      armDeadline(now);
    };
    const update = () => {
      if (raf !== null) return;
      const now = performance.now();
      const next = history.readDisplay(now);
      if (shown === null || next[0] !== shown[0] || next[1] !== shown[1]) {
        cancelWake();
        raf = requestAnimationFrame(draw);
      } else {
        armDeadline(now);
      }
    };
    const unsubscribe = history.subscribe(update);
    update();
    return () => {
      unsubscribe();
      cancelWake();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [history]);

  return (
    <div className="meter" role="img" aria-label="Master level meter">
      <div className="meter-track">
        <div ref={left} className="meter-bar" />
      </div>
      <div className="meter-track">
        <div ref={right} className="meter-bar" />
      </div>
    </div>
  );
}
