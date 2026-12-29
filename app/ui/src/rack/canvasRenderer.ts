import { EDGE } from "./rackLayout";
import { RING_GAP, RING_WIDTH } from "./glRenderer";
import { FLAG_BAR, FLAG_BEAT_B, FLAG_FOCUS, FLAG_SILENT, STRIDE, fillHeight, type GridLayout } from "./gridModel";
import type { GridRenderer, Palette, Rgba } from "./palette";
import { BAND_ALPHA, EMPTY_LIGHT, MIN_FACE_LIGHT, TOP_SHARE, bandHeight, bandLeft, bandRadius, bandWidth, createRepaint } from "./playheadColumn";

// The same picture as the WebGL2 renderer, with the Canvas 2D API, for a machine without WebGL2.
// It walks the cell records twice: the offset second ink first, then the cells.

const WHITE = "#fff";
const styles = new WeakMap<Rgba, string>();
/** A palette colour as a CSS one, made once. */
function css(colour: Rgba): string {
  let style = styles.get(colour);
  if (style === undefined) {
    const [r, g, b, a] = colour;
    style = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
    styles.set(colour, style);
  }
  return style;
}

/** Mixes `amount` of white into what is painted there. */
function lighten(ctx: CanvasRenderingContext2D, amount: number, x: number, y: number, w: number, h: number) {
  ctx.globalAlpha = amount;
  ctx.fillStyle = WHITE;
  ctx.fillRect(x, y, w, h);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

/** A Canvas 2D renderer. Without even a 2D context it draws nothing (and says so once). */
export function createCanvasRenderer(canvas: HTMLCanvasElement): GridRenderer {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    console.error("The step grid has no canvas to draw on.");
    return { draw() {}, dispose() {} };
  }
  const untouched = { from: 0, to: 0 };
  const repaint = createRepaint(canvas, untouched);
  return {
    draw(instances: Float32Array, layout: GridLayout, palette: Palette, playhead: number | null, flash: number) {
      const dpr = layout.dpr;
      const { from, to } = repaint(instances, layout, playhead);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.save();
      ctx.beginPath();
      if (untouched.to > untouched.from) {
        ctx.rect(from, 0, untouched.from - from, canvas.height);
        ctx.rect(untouched.to, 0, to - untouched.to, canvas.height);
      } else ctx.rect(from, 0, to - from, canvas.height);
      ctx.clip();
      ctx.clearRect(from, 0, to - from, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, EDGE * dpr, EDGE * dpr);
      const { radius } = palette;
      const [ox, oy] = palette.offset;
      // Skip the cells that paint nothing there: a ring or a shadow reaches up to EDGE past its cell.
      const first = from / dpr - 2 * EDGE;
      const last = to / dpr;
      const skipAfter = untouched.from / dpr;
      const skipBefore = untouched.to / dpr - 2 * EDGE;

      // Without a playhead no cell is inside the band.
      const left = playhead === null ? Infinity : bandLeft(layout, playhead);
      const width = playhead === null ? 0 : bandWidth(layout, playhead);
      if (playhead !== null && instances.length > 0) {
        ctx.globalAlpha = BAND_ALPHA;
        ctx.fillStyle = WHITE;
        roundRect(ctx, left, -EDGE, width, bandHeight(layout), bandRadius(radius));
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      // A coincident shadow would show through the antialiased corners of the fill.
      if (ox !== 0 || oy !== 0) {
        for (let o = 0; o < instances.length; o += STRIDE) {
          const x = instances[o];
          const w = instances[o + 2];
          const velocity = instances[o + 5];
          if (velocity < 0 || instances[o + 6] & FLAG_BAR || x + w < first || x > last || (x > skipAfter && x + w < skipBefore)) continue;
          ctx.fillStyle = css(palette.inksB[instances[o + 4]] ?? palette.inksB[0]);
          roundRect(ctx, x + ox, instances[o + 1] + oy, w, instances[o + 3], radius);
          ctx.fill();
        }
      }

      for (let o = 0; o < instances.length; o += STRIDE) {
        const x = instances[o];
        const y = instances[o + 1];
        const w = instances[o + 2];
        if (x + w < first || x > last || (x > skipAfter && x + w < skipBefore)) continue;
        const h = instances[o + 3];
        const ink = palette.inks[instances[o + 4]] ?? palette.inks[0];
        const velocity = instances[o + 5];
        const flags = instances[o + 6];
        const lit = velocity >= 0;
        if (flags & FLAG_BAR) {
          // A roll preview's note bar: solid ink.
          ctx.fillStyle = css(ink);
          roundRect(ctx, x, y, w, h, Math.min(radius, w / 2, h / 2));
          ctx.fill();
          continue;
        }

        ctx.fillStyle = css(lit ? palette.stepLit : flags & FLAG_BEAT_B ? palette.stepB : palette.stepA);
        roundRect(ctx, x, y, w, h, radius);
        ctx.fill();
        const inBand = x + w > left && x < left + width;
        if (lit || inBand) {
          ctx.save();
          ctx.clip();
          if (lit) {
            const fill = fillHeight(h, velocity);
            ctx.fillStyle = css(ink);
            ctx.fillRect(x, y + h - fill, w, fill);
            if (inBand) {
              const pulse = flags & FLAG_SILENT ? 0 : flash;
              lighten(ctx, Math.max(MIN_FACE_LIGHT, pulse * TOP_SHARE), x, y, w, h - fill);
              if (pulse > 0) lighten(ctx, pulse, x, y + h - fill, w, fill);
            }
          } else {
            // A roll row's well is lit only where the band crosses it.
            lighten(ctx, EMPTY_LIGHT, left, y, width, h);
          }
          ctx.restore();
        }

        if (flags & FLAG_FOCUS) {
          const out = RING_GAP + RING_WIDTH / 2;
          ctx.strokeStyle = css(palette.focus);
          ctx.lineWidth = RING_WIDTH;
          roundRect(ctx, x - out, y - out, w + 2 * out, h + 2 * out, radius === 0 ? 0 : radius + out);
          ctx.stroke();
        }
      }
      if (layout.open) ctx.clearRect(-EDGE, layout.open.top, layout.width + 2 * EDGE, layout.open.height);
      ctx.restore();
    },
    dispose() {},
  };
}
