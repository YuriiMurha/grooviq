import { useLayoutEffect, useState } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { isProjectReplacementPending, onProjectReplaceFailed, onProjectReplacing } from "../../project/replacement";

export type LofiActivity =
  | { status: "unavailable" | "idle" }
  | { status: "active"; peak: number | null };

const UNAVAILABLE: LofiActivity = { status: "unavailable" };
const IDLE: LofiActivity = { status: "idle" };
const STILL_ACTIVE: LofiActivity = { status: "active", peak: null };
const POLL_MS = 50;

export function useLofiActivity({ generation, revision, track, insert }: MixerInsertTarget) {
  const [activity, setActivity] = useState<LofiActivity>(UNAVAILABLE);

  useLayoutEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let meter: ReturnType<typeof openMixerInsertMeter> | null = null;
    let timer: number | undefined;
    let previous: MixerInsertMeterCapture | null = null;
    let redraw = () => {};

    const start = () => {
      if (meter || document.hidden || isProjectReplacementPending()) return;
      const reader = openMixerInsertMeter({ generation, revision, track, insert });
      meter = reader;

      function draw(force = false) {
        if (meter !== reader) return;
        const capture = reader.read();
        if (!capture) {
          if (previous) setActivity(UNAVAILABLE);
          previous = null;
          return;
        }
        if (!force && capture === previous) return;
        previous = capture;
        const peak = Math.min(1, Math.max(...capture.before, ...capture.after));
        if (peak === 0) {
          setActivity(IDLE);
          return;
        }
        setActivity(motion.matches ? STILL_ACTIVE : { status: "active", peak });
      }

      redraw = () => draw(true);
      const poll = () => { void reader.poll()?.then(() => draw()); };
      poll();
      timer = window.setInterval(() => {
        draw();
        poll();
      }, POLL_MS);
    };

    const stop = () => {
      window.clearInterval(timer);
      const retired = meter;
      meter = null;
      previous = null;
      redraw = () => {};
      void retired?.close();
    };
    const suspend = () => {
      stop();
      setActivity(UNAVAILABLE);
    };
    const visibility = () => {
      if (document.hidden) suspend();
      else start();
    };
    const onMotionChange = () => redraw();
    const offReplacing = onProjectReplacing(suspend);
    const offFailed = onProjectReplaceFailed(start);
    document.addEventListener("visibilitychange", visibility);
    motion.addEventListener("change", onMotionChange);
    start();
    return () => {
      stop();
      offReplacing();
      offFailed();
      document.removeEventListener("visibilitychange", visibility);
      motion.removeEventListener("change", onMotionChange);
    };
  }, [generation, revision, track, insert]);

  return activity;
}
