import { useId, type KeyboardEvent } from "react";
import { describeNoiseBed, NOISE_BEDS } from "./lofiColourModel";

export function NoiseBedSelector({ value, locked, onSelect }: {
  value: number;
  locked: boolean;
  onSelect: (value: number) => void;
}) {
  const label = useId();
  const description = useId();
  const hasBlend = !Number.isInteger(value);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const radios = [...event.currentTarget.querySelectorAll("button")];
    const current = radios.findIndex(button => button === event.target);
    if (current < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown": next = (current + 1) % radios.length; break;
      case "ArrowLeft":
      case "ArrowUp": next = (current + radios.length - 1) % radios.length; break;
      case "Home": next = 0; break;
      case "End": next = radios.length - 1; break;
      case " ": next = current; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (locked) return;
    radios[next].focus();
    if (next !== value) onSelect(next);
  };
  return (
    <div className="lofi-selector">
      <span id={label}>Noise type</span>
      <div className="dseg" role="radiogroup" aria-labelledby={label}
        aria-describedby={hasBlend ? description : undefined} onKeyDown={onKeyDown}>
        {NOISE_BEDS.map((name, index) => (
          <button key={name} type="button" className={index === value ? "on" : undefined} role="radio"
            aria-checked={index === value} aria-disabled={locked || undefined} tabIndex={index === Math.round(value) ? 0 : -1}
            onClick={() => { if (!locked && index !== value) onSelect(index); }}>{name}</button>
        ))}
      </div>
      {hasBlend && <span id={description}>Blend · {describeNoiseBed(value)}</span>}
    </div>
  );
}
