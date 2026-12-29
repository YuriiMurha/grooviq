import { useEffect, useRef, useState } from "react";
import { Knob } from "../controls/Knob";
import { MAX_GAIN, sliceNumber, type Control } from "./blocks";
import { noteName } from "./samplerLayout";
import type { useCuts } from "./useCuts";
import type { useShape } from "./useShape";

type Props = {
  shape: ReturnType<typeof useShape>; index: number; compact: boolean; act: ReturnType<typeof useCuts>["act"];
  preview: (show: boolean) => void;
};

export function ShapeStrip({ shape, index, compact, act, preview }: Props) {
  const { picture: { slices, frames, rate }, all, setAll, disabled, control } = shape;
  const slice = slices[index];
  const [more, expand] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!more) return;
    const outside = (e: Event) => { if (!popup.current?.contains(e.target as Node)) expand(false); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside);
      preview(false);
    };
  }, [more, preview]);
  const field = (id: Control, label: string, does: string, min: number, max: number, format: (v: number) => string) =>
    <Knob id={"slice-" + id} variant="field" name={"Slice " + label.toLowerCase()} label={label}
      param={{ min, max, default: id === "gain" ? 1 : 0, curve: "lin", stepped: id === "cents", dragPixels: 240 }}
      value={slice[id]} format={format} does={does} control={control(id)} disabled={disabled} />;
  const toggle = (id: "reverse" | "muted", label: string) => {
    const mixed = all && slices.some(s => s[id] !== slice[id]);
    return <button type="button" className={`dtoggle${slice[id] ? " on" : ""}`} disabled={disabled}
      aria-pressed={mixed ? "mixed" : slice[id]} aria-description={mixed ? "Mixed" : undefined}
      data-hint={`${mixed ? "Mixed. " : ""}Turn ${label} ${slice[id] ? "off" : "on"} for ${all ? "all slices" : "this slice"}.`}
      onClick={e => { e.currentTarget.focus(); act({ type: "toggle", field: id }, slice.id, all); }}>
      <span className="dtoggle-led" aria-hidden="true" />{label}
    </button>;
  };
  return <div className="block-detail shape-strip">
    <b>Slice {sliceNumber(slice)}</b><strong>{noteName(slice.key)}</strong>
    <button className="dbutton" type="button" aria-pressed={all} disabled={disabled || shape.held}
      data-hint="Move all slices together until the first reaches a limit." onClick={() => setAll(!all)}>All</button>
    {field("cents", "Pitch", "Higher is also shorter with timing Off.", -1200, 1200, v => (v > 0 ? "+" : "") + v / 100 + " st")}
    {field("gain", "Level", "Adjust slice volume.", 0, MAX_GAIN, v => v === 0 ? "Silent" : (20 * Math.log10(v)).toFixed(1) + " dB")}
    <span className="shape-range">{(slice.start / rate).toFixed(3)} – {((slices[index + 1]?.start ?? frames) / rate).toFixed(3)} s</span>
    <div ref={popup} className="shape-more" onKeyDown={e => {
      if (e.key === "Escape" && more) { e.stopPropagation(); expand(false); opener.current?.focus(); }
    }}>
      {compact && <button type="button" className="dbutton" aria-expanded={more} ref={opener}
        onClick={e => { e.currentTarget.focus(); expand(!more); }}>More</button>}
      {(!compact || more) && <div role="group" aria-label="Slice controls" className={compact ? "shape-options popup" : "shape-options"}>
        {field("fadeOut", "End fade", "Fade the end of the slice.", 0, (slices[index + 1]?.start ?? frames) - slice.start,
          v => Number((v * 1000 / rate).toFixed(2)) + " ms")}
        {toggle("reverse", "Reverse")}{toggle("muted", "Mute")}
        <button type="button" className="dbutton" disabled={disabled}
          data-hint="Move flags to the nearest sixteenth where they fit. Source cuts stay put."
          onFocus={() => preview(true)} onBlur={() => preview(false)}
          onPointerEnter={() => preview(true)} onPointerLeave={() => preview(false)}
          onClick={e => {
            if (compact) { expand(false); opener.current?.focus(); }
            else e.currentTarget.focus();
            act({ type: "tighten" });
          }}>Tighten</button>
      </div>}
    </div>
  </div>;
}
