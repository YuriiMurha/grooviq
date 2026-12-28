import { useEffect, useRef, type RefObject } from "react";
import type { LiveFrame } from "../live/decode";
import { displayTicks, formatPosition, type Signature } from "./position";

interface Props {
  latest: RefObject<LiveFrame | null>;
  positionChangedRef: RefObject<(() => void) | null>;
  bpm: number;
  signature: Signature;
  /** The output's rate, for the latency shift. */
  sampleRate: number;
  playMode: "pattern" | "song" | null;
}

const IDLE = "1.1.01";

/** Coalesces live position changes into one DOM update per frame. */
export function PositionReadout({ latest, positionChangedRef, bpm, signature, sampleRate, playMode }: Props) {
  const text = useRef<HTMLSpanElement>(null);
  const { beats, unit } = signature;

  useEffect(() => {
    const label = text.current;
    if (!label) return;
    let raf: number | null = null;
    const draw = () => {
      raf = null;
      const frame = latest.current;
      const next = frame
        ? formatPosition(
            displayTicks(frame.positionTicks, frame.outputLatencyFrames, bpm, sampleRate),
            { beats, unit },
          )
        : IDLE;
      if (label.textContent !== next) label.textContent = next;
    };
    const schedule = () => {
      if (raf === null) raf = requestAnimationFrame(draw);
    };
    positionChangedRef.current = schedule;
    schedule();
    return () => {
      positionChangedRef.current = null;
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [latest, positionChangedRef, bpm, beats, unit, sampleRate]);

  return (
    <div className="position" data-hint={playMode ? `Where the ${playMode} is now: bar, beat and step (a sixteenth).` : "Current playback position: bar, beat and step (a sixteenth)."}>
      <span ref={text} className="position-value" role="timer" aria-label="Position">
        {IDLE}
      </span>
      <span className="field-caption">Bar, beat, step</span>
    </div>
  );
}
