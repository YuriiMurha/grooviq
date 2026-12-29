import type { FrameRange, VisibleBlock } from "./blockView";

export type Peaks = FrameRange & { data: Float32Array };
export type BlockRect = VisibleBlock & { top: number; height: number };
export type Tick = { x: number; major: boolean; label: string };

export function pitchLayout(height: number) {
  const size = Math.min(height - 8, Math.max(34, Math.floor(height * 0.38)));
  const center = (cents: number) => height / 2 - cents / 2400 * (height - size - 12);
  return { size, center };
}

/** Draw no more grid lines than the current window can distinguish. */
export function ruler(view: FrameRange, width: number, beat: number, beats: number) {
  const span = view.end - view.start;
  const px = width / span;
  const bar = beats * beat;
  const ticks: Tick[] = [];
  if (width <= 0) return ticks;
  let step = beat / 4;
  if (step * px < 10) step = beat;
  if (step * px < 10) step = bar;
  while (step * px < 10) step *= 2;
  const labelEvery = Math.max(1, 2 ** Math.ceil(Math.log2(52 / (bar * px))));
  for (let n = Math.ceil(view.start / step); n * step < view.end; n++) {
    const t = n * step;
    const quarter = Math.round(t / beat * 4);
    const major = quarter % (4 * beats) === 0;
    const count = 1 + Math.floor(quarter / (4 * beats));
    const show = major && (count - 1) % labelEvery === 0;
    const label = show ? String(count) : !major && quarter % 4 === 0 && beat * px >= 54 ? count + "." + (1 + quarter / 4 % beats) : "";
    ticks.push({ x: (t - view.start) * px, major, label });
  }
  return ticks;
}

function wave(g: CanvasRenderingContext2D, block: BlockRect, peaks: Peaks, left: number, width: number, scale: number) {
  const { data } = peaks;
  if (!data.length) return;
  const columns = Math.max(1, Math.round(width * scale));
  const bins = data.length / 2;
  const start = (block.start - peaks.start) * bins / (peaks.end - peaks.start);
  const step = (block.end - block.start) * bins / (peaks.end - peaks.start) / columns;
  const pad = block.height > 55 ? 21 : block.height > 28 ? 14 : 4;
  const half = Math.max(1, (block.height - pad - 5) / 2);
  const mid = block.top + pad + half;
  g.beginPath();
  for (let x = 0; x < columns; x++) {
    const a = Math.max(0, Math.min(bins - 1, Math.floor(start + x * step)));
    const b = Math.min(bins, Math.max(a + 1, Math.floor(start + (x + 1) * step)));
    let low = data[2 * a], high = data[2 * a + 1];
    for (let i = a + 1; i < b; i++) {
      low = Math.min(low, data[i * 2]);
      high = Math.max(high, data[i * 2 + 1]);
    }
    const y = mid - half * Math.min(1, high);
    g.rect(left + x / scale, y, 1 / scale, Math.max(1 / scale, mid - half * Math.max(-1, low) - y));
  }
  g.fill();
}

export function paintBlocks(canvas: HTMLCanvasElement, width: number, height: number, scale: number,
  ticks: Tick[], blocks: BlockRect[], peaks: Peaks, trim: FrameRange) {
  if (!width || !height) return;
  const w = Math.round(width * scale), h = Math.round(height * scale);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const g = canvas.getContext("2d");
  if (!g) return;
  const style = getComputedStyle(canvas);
  const color = (key: string) => style.getPropertyValue(key).trim();
  const ink = style.color, stock = color("--well");
  const { center } = pitchLayout(height);
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.clearRect(0, 0, width, height);
  for (let i = -12; i <= 12; i++) {
    if (height < 124 && i % 4) continue;
    g.fillStyle = i === 0 ? color("--roll-bar") : i % 12 === 0 ? color("--roll-beat") : color("--roll-line");
    g.fillRect(0, Math.round(center(i * 100)), width, 1);
  }
  for (const tick of ticks) {
    g.fillStyle = color(tick.major ? "--roll-bar" : tick.label ? "--roll-beat" : "--roll-line");
    g.fillRect(Math.round(tick.x), 0, 1, height);
  }
  for (const block of blocks) {
    const { left, right, slice, top, height: size } = block;
    const gap = Math.min(4, (right - left) * 0.15);
    const width = Math.max(1 / scale, right - left - gap);
    const x = left + gap / 2;
    g.save();
    g.beginPath();
    g.roundRect(x, top, width, size, 3);
    g.clip();
    g.fillStyle = ink;
    g.globalAlpha = slice.muted ? 0.16 : 0.38;
    g.fillRect(x, top, width, size);
    g.globalAlpha = 1;
    if (!slice.muted) {
      const fill = Math.min(1, slice.gain) * (size - (size > 55 ? 20 : 14));
      g.fillRect(x, top + size - fill, width, fill);
    }
    g.fillStyle = ink;
    if (size > 28) g.fillRect(x, top, width, size > 55 ? 20 : 14);
    g.fillStyle = slice.muted || slice.gain < 0.5 ? color("--text") : stock;
    wave(g, block, peaks, x, width, scale);
    g.restore();
  }
  g.fillStyle = color("--bg");
  g.globalAlpha = 0.76;
  g.fillRect(0, 0, Math.max(0, trim.start), height);
  g.fillRect(trim.end, 0, Math.max(0, width - trim.end), height);
  g.globalAlpha = 1;
  g.fillStyle = color("--text");
  for (const x of [trim.start, trim.end]) {
    if (x >= 0 && x <= width) g.fillRect(Math.min(width - 1, Math.round(x)), 0, 1, height);
  }
}
