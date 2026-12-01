import { useLayoutEffect, useState } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { isProjectReplacementPending, onProjectReplaceFailed, onProjectReplacing } from "../../project/replacement";
import { LIVE_WINDOW_MS, livePeakPlot, type PeakPair, type TimedPair } from "./peakPlot";

const POLL_MS = 50;
const REDUCED_REFRESH_MS = 500;

type LivePeaks = {
  status: "live" | "idle" | "unavailable";
  plot: ReturnType<typeof livePeakPlot> | null;
};

const UNAVAILABLE: LivePeaks = { status: "unavailable", plot: null };
const IDLE: LivePeaks = { status: "idle", plot: null };

/** Only the signal surface renders for a fresh capture. The mixer owns the checked target. */
export function useLivePeaks({ generation, revision, track, insert }: MixerInsertTarget) {
  const [signal, setSignal] = useState<LivePeaks>(UNAVAILABLE);

  useLayoutEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let meter: ReturnType<typeof openMixerInsertMeter> | null = null;
    let timer: number | undefined;
    let previous: MixerInsertMeterCapture | null = null;
    let history: TimedPair[] = [];
    let lastDraw = -Infinity;

    const clear = (state: LivePeaks) => {
      history = [];
      lastDraw = -Infinity;
      setSignal(state);
    };

    const stop = () => {
      window.clearInterval(timer);
      timer = undefined;
      const retired = meter;
      meter = null;
      previous = null;
      void retired?.close();
    };

    const start = () => {
      if (meter || document.hidden || isProjectReplacementPending()) return;
      const reader = openMixerInsertMeter({ generation, revision, track, insert });
      meter = reader;

      function draw() {
        if (meter !== reader) return;
        // A slow outstanding poll can outlive its last readable capture.
        const capture = reader.read();
        if (!capture) {
          if (previous) clear(UNAVAILABLE);
          previous = null;
          return;
        }
        if (capture === previous) return;
        if (previous && capture.mixRevision !== previous.mixRevision) {
          history = [];
          lastDraw = -Infinity;
        }
        previous = capture;
        const peaks: PeakPair = [Math.max(...capture.before), Math.max(...capture.after)];
        if (peaks[0] === 0 && peaks[1] === 0) {
          clear(IDLE);
          return;
        }
        const time = performance.now();
        history.push({ time, peaks });
        while (history[0].time < time - LIVE_WINDOW_MS) history.shift();
        if (motion.matches && time - lastDraw < REDUCED_REFRESH_MS) return;
        lastDraw = time;
        setSignal({ status: "live", plot: livePeakPlot(history) });
      }

      const poll = () => { void reader.poll()?.then(draw); };
      poll();
      timer = window.setInterval(() => {
        draw();
        poll();
      }, POLL_MS);
    };

    const suspend = () => {
      stop();
      clear(UNAVAILABLE);
    };
    const onVisibility = () => {
      if (document.hidden) suspend();
      else start();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const offReplacing = onProjectReplacing(suspend);
    const offFailed = onProjectReplaceFailed(start);
    start();
    return () => {
      stop();
      offReplacing();
      offFailed();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [generation, revision, track, insert]);

  return signal;
}
