import type { ComponentPropsWithRef, CSSProperties } from "react";
import "./slider.css";

type Props = Omit<ComponentPropsWithRef<"input">, "type" | "min" | "max" | "value" | "defaultValue"> & {
  "aria-label": string;
  min: number;
  max: number;
  value: number;
};

/** The input owns the gesture. Its caller decides when to commit a changed value. */
export function Slider({ min, max, value, style, className = "", ...props }: Props) {
  const progress = max > min ? (value - min) / (max - min) : 0;
  return <input {...props} type="range" min={min} max={max} value={value}
    className={`kit-slider ${className}`} style={{ ...style, "--slider-progress": progress } as CSSProperties} />;
}
