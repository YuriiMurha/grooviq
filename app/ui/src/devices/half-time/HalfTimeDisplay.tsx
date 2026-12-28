import { useLayoutEffect, useState, type CSSProperties } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import type { InsertEditorContext } from "../../mixer/insertEditorRegistry";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { MIXER_METER_POLL_MS } from "../../mixer/mixerMeterDriver";
import { isProjectReplacementPending, onProjectReplacing } from "../../project/replacement";
import { keepLastReading, sample, signalPlot, ticks, transport, type Point, type Timing } from "./halfTime";

const duration = (s: number) => `${Number(s.toFixed(3))} s`;

export function TimingDiagram({ model, windowLabel }: { model: Timing; windowLabel: string }) {
  const { seconds, sourceSeconds, ratio } = model;
  return (
    <div className="ht-plot" role="img"
      aria-label={`Timing model. The first ${duration(sourceSeconds)} of each ${duration(seconds)} recording fills the playback window of ${windowLabel}.`}>
      <div className="ht-grid" style={{ "--cycle": `${Math.max(3, seconds * 2)}s` } as CSSProperties}>
        {[false, true].map(playback => (
          <div className="ht-lane" key={String(playback)}>
            {ticks(model, playback).map(({ x, beat }) => (
              <i className={beat ? "ht-beat" : undefined} key={x} style={{ left: `${x * 100}%` }} />
            ))}
          </div>
        ))}
        <div className="ht-source" style={{ width: `${ratio * 100}%` }}><i className="ht-cursor" /></div>
        <i className="ht-cursor" />
      </div>
      <div className="ht-axis">
        <span>Timing model</span>
        <span>First {duration(sourceSeconds)} stretched to {duration(seconds)}</span>
        <span>{windowLabel}</span>
      </div>
    </div>
  );
}

type SignalProps = Pick<InsertEditorContext, "latestLive"> & {
  target: MixerInsertTarget;
  pending: boolean;
  seconds: number;
};
type Reading = { plot: ReturnType<typeof signalPlot>; point: Point; seconds: number; held: boolean }
  | "Playback stopped" | "Levels unavailable";

function useSignal({ target, latestLive, seconds, pending }: SignalProps) {
  const [reading, setReading] = useState<Reading>("Levels unavailable");
  useLayoutEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let meter: ReturnType<typeof openMixerInsertMeter> | null = null;
    let previous: MixerInsertMeterCapture | null = null;
    let lastPaint = -Infinity;
    const resumedAt = performance.now();
    const history: Point[] = [];
    function clear() {
      history.length = 0;
      previous = null;
      lastPaint = -Infinity;
    }
    function close() {
      void meter?.close();
      meter = null;
      clear();
    }
    function suspend() {
      close();
      setReading("Levels unavailable");
    }
    function tick() {
      const now = performance.now();
      const state = transport(latestLive?.current, now);
      if (document.hidden || isProjectReplacementPending() || state !== "playing") {
        close();
        setReading(state === "stopped" ? "Playback stopped" : "Levels unavailable");
        return;
      }
      // Retire the old lease during a write. Keep only the labelled snapshot until
      // the new revision supplies its first pair, never joining the two histories.
      if (pending) {
        setReading(last => typeof last === "object" && !last.held ? { ...last, held: true } : last);
        return;
      }
      meter ??= openMixerInsertMeter(target);
      const capture = meter.read(now);
      void meter.poll();
      if (!capture) {
        clear();
        setReading(last => typeof last === "object" && keepLastReading(last.held, resumedAt, now) ? last : "Levels unavailable");
        return;
      }
      if (previous === capture) return;
      if (previous && previous.mixRevision !== capture.mixRevision) clear();
      previous = capture;
      const point = sample(capture, now);
      history.push(point);
      while (history[0].time < now - seconds * 1000) history.shift();
      if (reduced.matches && now - lastPaint < 500) return;
      lastPaint = now;
      setReading({ point, plot: signalPlot(history, seconds), seconds, held: false });
    }
    const off = onProjectReplacing(suspend);
    document.addEventListener("visibilitychange", tick);
    const timer = window.setInterval(tick, MIXER_METER_POLL_MS);
    tick();
    return () => {
      off();
      document.removeEventListener("visibilitychange", tick);
      window.clearInterval(timer);
      close();
    };
  }, [target, latestLive, seconds, pending]);
  return reading;
}

function db(peak: number) {
  return peak === 0 ? "silent" : `${(20 * Math.log10(peak)).toFixed(1)} dB`;
}

export function Signal(props: SignalProps) {
  const reading = useSignal(props);
  if (typeof reading === "string") {
    return (
      <div className="ht-plot ht-empty">
        <span role="status" className={props.pending ? "visually-hidden" : undefined}>{reading}</span>
        {props.pending && <span aria-hidden="true">Updating insert…</span>}
      </div>
    );
  }
  const { plot, point, seconds, held } = reading;
  const last = plot[plot.length - 1];
  return (
    <div className="ht-plot" role="img" aria-label={`${held ? "Last reading. " : ""}Input ${db(point.before)}, output ${db(point.after)}`}>
      <div className="ht-levels">
        <div className="ht-scale"><span>+12</span><span>0 dB</span><span>−24</span><span>−48</span></div>
        <svg viewBox="0 0 400 60" preserveAspectRatio="none" aria-hidden="true">
          {[0, 12, 36, 60].map(y => <line key={y} x2="400" y1={y} y2={y} stroke="var(--line)" />)}
          {(["output", "input"] as const).map(key => (
            <g key={key} stroke={key === "input" ? "var(--ht-in)" : "var(--ht-out)"}>
              <polyline fill="none" points={plot.map(p => `${p.x},${p[key]}`).join(" ")} />
              <line x1={last.x} x2={last.x} y1={last[key]} y2={last[key]} strokeLinecap="round" strokeWidth="5" />
            </g>
          ))}
        </svg>
      </div>
      <div className="ht-axis">
        <span>{held ? duration(seconds) : `${duration(seconds)} ago`}</span>
        <span>In {db(point.before)} · Out {db(point.after)}</span>
        <span>{held ? "Last reading" : "Now"}</span>
      </div>
    </div>
  );
}
