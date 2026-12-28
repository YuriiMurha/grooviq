type Ink = { height: number; pitch: number; ink: string; stock: string; pattern: CanvasPattern };
const patterns = new WeakMap<CanvasRenderingContext2D, Ink>();

/** Repeat a single column of staggered dots, fading out towards the peak contour. */
export function waveformInk(
  context: CanvasRenderingContext2D, scale: number, height: number, ink: string, stock: string,
) {
  const pitch = Math.max(2, Math.round(4 * scale));
  const cached = patterns.get(context);
  if (cached && cached.height === height && cached.pitch === pitch && cached.ink === ink && cached.stock === stock) {
    return cached.pattern;
  }
  const tile = document.createElement("canvas");
  tile.width = pitch;
  tile.height = height;
  const g = tile.getContext("2d");
  if (!g) return ink;
  g.fillStyle = stock;
  g.fillRect(0, 0, pitch, height);
  g.fillStyle = ink;
  g.globalAlpha = 0.32;
  g.fillRect(0, 0, pitch, height);
  g.globalAlpha = 1;
  g.beginPath();
  for (let row = 0, y = 0; y <= height; row++, y += pitch / 2) {
    const radius = pitch * (0.41 - 0.29 * Math.abs(2 * y / height - 1));
    for (let x = row % 2 ? pitch / 2 : 0; x <= pitch; x += pitch) {
      g.moveTo(x + radius, y);
      g.arc(x, y, radius, 0, 2 * Math.PI);
    }
  }
  g.fill();
  const pattern = context.createPattern(tile, "repeat-x");
  if (!pattern) return ink;
  patterns.set(context, { height, pitch, ink, stock, pattern });
  return pattern;
}
