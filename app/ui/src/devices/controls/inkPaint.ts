import { useId, type CSSProperties } from "react";

export function useInkId() {
  return `ink${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
}

/** Spread on the display's <svg>: lets CSS say `fill: var(--dw-dots)`, `var(--dw-pixels)` or `var(--dw-fade)`. */
export const inkVars = (id: string) => ({ "--dw-dots": `url(#${id}-dots)`, "--dw-pixels": `url(#${id}-pixels)`, "--dw-fade": `url(#${id}-fade)` }) as CSSProperties;
