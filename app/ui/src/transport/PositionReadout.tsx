import { useLayoutEffect, useRef, type RefObject } from "react";
import type { LiveFrame } from "../live/decode";
import { displayTicks, formatPosition, type Signature } from "./position";
import "./position.css";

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

/** Coalesces position changes during playback. A stopped seek updates immediately. */
export function PositionReadout({ latest, positionChangedRef, bpm, signature, sampleRate, playMode }: Props) {
  const timer = useRef<HTMLSpanElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const digits = useRef<HTMLSpanElement>(null);
  const { beats, unit } = signature;

  useLayoutEffect(() => {
    const readout = timer.current;
    const label = text.current;
    const display = digits.current;
    if (!readout || !label || !display) return;
    let previous = "";
    const show = (next: string) => {
      if (next === previous) return;
      // The decimal points can move even at the same length (9.10 to 10.1).
      // Reuse the slots while the number of digits in each field is unchanged.
      if (next.length !== previous.length || next.indexOf(".") !== previous.indexOf(".")) {
        display.replaceChildren(...Array.from(next, character => {
          const slot = document.createElement("span");
          slot.className = character === "." ? "position-dot" : "position-digit";
          return slot;
        }));
        previous = "";
      }
      for (let i = 0; i < next.length; i++) {
        if (next[i] === "." || next[i] === previous[i]) continue;
        const slot = display.children[i] as HTMLElement;
        slot.style.transform = `translateY(-${Number(next[i]) * 100}%)`;
      }
      label.textContent = next;
      readout.setAttribute("aria-label", `Position ${next}`);
      previous = next;
    };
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
      show(next);
    };
    const schedule = () => {
      if (!latest.current?.playing) {
        if (raf !== null) cancelAnimationFrame(raf);
        draw();
      } else if (raf === null) raf = requestAnimationFrame(draw);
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
      <span ref={timer} className="position-value" role="timer" aria-label={`Position ${IDLE}`}>
        <span ref={text} hidden>{IDLE}</span>
        <span ref={digits} className="position-digits" aria-hidden="true" />
      </span>
      <span className="field-caption">Bar, beat, step</span>
    </div>
  );
}
