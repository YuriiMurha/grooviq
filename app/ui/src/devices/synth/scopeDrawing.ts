// How the output scope looks (from CSS) and how it is drawn.
import { scopeSample } from "./scopeWake";

/** How the trace is drawn. Read from CSS once per theme, never while it moves. */
export interface ScopeLook {
  ink: string;
  /** A second trace under the first ("" for none): its colour, width and offset. */
  under: string;
  underWidth: number;
  shift: number;
  width: number;
  /** 0 draws a line; above 0 the trace becomes blocks this many px wide and high. */
  block: number;
}

export function readScopeLook(canvas: HTMLCanvasElement): ScopeLook {
  const css = getComputedStyle(canvas);
  const px = (name: string, fallback: number) => Number.parseFloat(css.getPropertyValue(name)) || fallback;
  return {
    ink: css.color,
    under: css.getPropertyValue("--scope-under").trim(),
    underWidth: px("--scope-under-width", 1.5),
    shift: px("--scope-shift", 0),
    width: px("--scope-width", 1.5),
    block: px("--scope-block", 0),
  };
}

/** Match the backing store to displayed pixels, keeping drawing units in device CSS pixels. */
export function fitScope(canvas: HTMLCanvasElement, scale: number): number {
  const density = window.devicePixelRatio || 1;
  // The rendered box includes the window transform and preserves fractional CSS pixels.
  const box = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(box.width * density));
  const h = Math.max(1, Math.round(box.height * density));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  return scale * density;
}

export function drawScope(ctx: CanvasRenderingContext2D, scope: readonly number[], look: ScopeLook, ratio: number) {
  const w = ctx.canvas.width / ratio;
  const h = ctx.canvas.height / ratio;
  const y = (i: number) => h / 2 - scopeSample(scope[Math.min(255, Math.round(i))]) * (h / 2 - 5);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (look.block > 0) {
    const b = look.block;
    ctx.fillStyle = look.ink;
    let last = Math.round(y(0) / b);
    for (let x = 0; x < w; x += b) {
      const row = Math.round(y((x / w) * 255) / b);
      const top = Math.min(row, last);
      for (let r = top; r <= Math.max(row, last); r++) ctx.fillRect(x, r * b, b - 0.7, b - 0.7);
      last = row;
    }
    return;
  }
  const trace = (offset: number) => {
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const px = (i * w) / 255 + offset;
      if (i) ctx.lineTo(px, y(i) + offset); else ctx.moveTo(px, y(i) + offset);
    }
    ctx.stroke();
  };
  ctx.lineJoin = "round";
  if (look.under) {
    ctx.strokeStyle = look.under;
    ctx.lineWidth = look.underWidth;
    trace(look.shift);
  }
  ctx.strokeStyle = look.ink;
  ctx.lineWidth = look.width;
  trace(0);
}
