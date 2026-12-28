// Paint a display can use from CSS: a graded halftone, a pixel lattice and a vertical fade, all in
// the card's own colour. They sit inside the display's SVG, so `--kc` reaches them by inheritance
// and one set of rules serves every section. A theme that wants none never references them.
import { useMemo } from "react";

interface Props {
  id: string;
  h: number;
  /** The y the plot fills towards: dots are smallest there and grow with the distance. */
  base: number;
  top: number;
  bottom: number;
}

const PITCH = 4;

/** A 45 degree screen: rows half a pitch apart, every second one shifted by half a pitch. */
function screen({ base, top, bottom }: Pick<Props, "base" | "top" | "bottom">): string {
  const reach = Math.max(1, base - top, bottom - base);
  let d = "";
  for (let row = 0, y = top - PITCH; y <= bottom + PITCH; row++, y += PITCH / 2) {
    const r = 0.55 + 1.35 * Math.min(1, Math.abs(y - base) / reach);
    for (const x of row % 2 ? [PITCH / 2] : [0, PITCH]) {
      d += `M${(x - r).toFixed(2)} ${y.toFixed(2)}a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(2 * r).toFixed(2)} 0a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(-2 * r).toFixed(2)} 0`;
    }
  }
  return d;
}

export function DisplayInk({ id, h, base, top, bottom }: Props) {
  const dots = useMemo(() => screen({ base, top, bottom }), [base, top, bottom]);
  return (
    <defs>
      <pattern id={`${id}-dots`} width={PITCH} height={Math.max(1, h)} patternUnits="userSpaceOnUse">
        <path className="dw-dots" d={dots} />
      </pattern>
      <pattern id={`${id}-pixels`} width={3} height={3} patternUnits="userSpaceOnUse">
        <rect className="dw-dots" width={2.3} height={2.3} />
      </pattern>
      <linearGradient id={`${id}-fade`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
        <stop className="dw-fade-top" offset="0" />
        <stop className="dw-fade-end" offset="1" />
      </linearGradient>
    </defs>
  );
}

/** A point to grab. A square with rounded corners, so CSS alone makes it round (`rx`) or square. */
export function PlotPoint({ className, x, y, r }: { className: string; x: number; y: number; r: number }) {
  return <rect className={`${className} dw-point`} x={x - r} y={y - r} width={2 * r} height={2 * r} rx={r} />;
}
