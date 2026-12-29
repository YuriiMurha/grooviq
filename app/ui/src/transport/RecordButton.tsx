import { useSyncExternalStore } from "react";
import type { RecordPresses } from "../hint/recordingEnd";

interface Props {
  recording: boolean;
  presses: RecordPresses;
  onToggle: (shown: boolean) => void;
}

/** Record: what is played while the pattern loops is added to it. */
export function RecordButton({ recording, presses, onToggle }: Props) {
  const requested = useSyncExternalStore(presses.subscribe, presses.get);
  const shown = requested ?? recording;
  return (
    <button
      type="button"
      className="transport-btn record"
      aria-label="Record" title="Record (R with typing keyboard off)"
      aria-pressed={shown}
      aria-busy={requested !== undefined}
      data-hint="Record what you play into the pattern while it loops (R)."
      onClick={() => onToggle(shown)}
    >
      <svg viewBox="0 0 16 16" aria-hidden>
        <circle cx="8" cy="8" r="4.5" fill="currentColor" />
      </svg>
    </button>
  );
}
