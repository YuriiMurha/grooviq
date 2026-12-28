import type { Output } from "../audio";
import { kindWarns } from "./kind";
import { Icon } from "../kit/icons";

interface Props {
  output: Output | null;
  latencyMs: number | null;
  open: boolean;
  tone?: boolean;
  onToggle: () => void;
}

/** The toolbar chip: what plays now, and how late. Speakers get the warning style. */
export function OutputChip({ output, latencyMs, open, tone, onToggle }: Props) {
  const warn = output !== null && kindWarns(output.kind);
  const name = output?.name ?? "No output";
  const label = `Settings · ${name}${latencyMs !== null ? ` · ${latencyMs} ms` : ""}${tone ? " · Test tone on" : ""}`;
  return (
    <button
      type="button"
      className={`chip${warn ? " warn" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={label} data-tone={tone || undefined}
      onClick={event => { event.currentTarget.focus({ preventScroll: true }); onToggle(); }}
      title={warn ? label + " · Playing on speakers" : label}
      data-hint="Open Settings for output, test tone, appearance and MIDI."
    >
      <Icon name="settings" />
      <span className="chip-name">{tone ? "Test tone on" : name}</span>
      {output && latencyMs !== null && <span className="chip-latency">{latencyMs} ms</span>}
    </button>
  );
}
