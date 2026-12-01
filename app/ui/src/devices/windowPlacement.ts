// Where a device window sits and how large it is drawn. A device is laid out at its design size
// and scaled down (never up) to fit the app window.

/** The synth and sampler editors' design size, CSS px, title bar included. */
export const DESIGN_W = 880;
export const DESIGN_H = 520;
/** Gutters that leave room for the full editor above the hint bar at 900 × 560. */
const MARGIN_X = 10;
const MARGIN_Y = 4;
/** How much of a dragged window must stay on screen to grab it again. */
const KEEP = 80;
/** How far the opening diagonal steps down and right. */
const CASCADE = 24;

export interface Placement {
  x: number;
  y: number;
}

/** The scale (0..1] that fits the design size inside the view. */
export function fitScale(viewW: number, viewH: number, reserveBottom: number): number {
  const usableH = viewH - reserveBottom;
  const s = Math.min(1, (viewW - 2 * MARGIN_X) / DESIGN_W, (usableH - 2 * MARGIN_Y) / DESIGN_H);
  return Math.max(0.25, s);
}

/** Where the `index`th open window first appears: centred, then cascading. */
export function initialPlacement(viewW: number, viewH: number, scale: number, index: number, reserveBottom: number): Placement {
  const freeX = viewW - DESIGN_W * scale;
  const freeY = viewH - reserveBottom - DESIGN_H * scale;
  const centerX = Math.round(freeX / 2);
  const centerY = Math.round(freeY / 2);
  const diagonal = (step: number) => containPlacement({
    x: centerX + step * CASCADE,
    y: centerY + step * CASCADE,
  }, viewW, viewH, scale, reserveBottom);
  if (freeX < 0 || freeY < 0) return diagonal(index);

  const maxX = Math.floor(freeX);
  const maxY = Math.floor(freeY);
  const lastDiagonalIndex = Math.ceil(Math.max(maxX - centerX, maxY - centerY) / CASCADE);
  if (index >= (maxX + 1) * (maxY + 1)) return diagonal(index);

  // Reserve an exposed title-bar strip for each of the first four openings.
  const lastProtectedStep = 3;
  const verticalSlack = maxY - centerY;
  const diagonalHasClearance = maxX - centerX >= (lastProtectedStep - 1) * CASCADE + MARGIN_X;
  const reserveClearance = !diagonalHasClearance && maxX >= 2 * MARGIN_X && verticalSlack >= MARGIN_Y;
  const lastStep = reserveClearance ? Math.max(lastDiagonalIndex, lastProtectedStep) : lastDiagonalIndex;
  const key = ({ x, y }: Placement) => y * (maxX + 1) + x;
  const used = new Set<number>();
  for (let step = 0; step <= lastStep; step++) {
    const place = diagonal(step);
    if (reserveClearance && step > 0 && step <= lastProtectedStep) {
      if (verticalSlack >= lastProtectedStep * MARGIN_Y) {
        place.y = Math.min(place.y, maxY - (lastProtectedStep - step) * MARGIN_Y);
      } else {
        // With less height, put the next bars at the right and left edges, then between them.
        place.y = maxY;
        if (step === 2) place.x = 0;
        if (step === 3) place.x = centerX;
      }
    }
    const position = key(place);
    if (used.has(position)) continue;
    if (used.size === index) return place;
    used.add(position);
  }

  // Wrap through the remaining spaced positions, starting along the bottom edge.
  const columnStep = Math.min(CASCADE, Math.max(1, Math.floor(maxX / 2)));
  const lastColumn = Math.ceil(maxX / columnStep);
  const lastRow = Math.ceil(maxY / CASCADE);
  let remaining = index - used.size;
  for (let row = 0; row <= lastRow; row++) {
    const y = Math.max(0, maxY - row * CASCADE);
    for (let column = 0; column <= lastColumn; column++) {
      const x = Math.min(maxX, column * columnStep);
      if (used.has(key({ x, y }))) continue;
      if (remaining === 0) return { x, y };
      remaining--;
    }
  }
  return diagonal(index);
}

/** Keeps enough of the window, and all of its title bar's height, on screen. */
export function clampPlacement(p: Placement, viewW: number, viewH: number, scale: number): Placement {
  const w = DESIGN_W * scale;
  const x = Math.min(viewW - KEEP, Math.max(KEEP - w, p.x));
  const y = Math.min(viewH - KEEP * scale, Math.max(0, p.y));
  return { x: Math.round(x), y: Math.round(y) };
}

/** Resize keeps every control visible. Below the minimum scale's physical size, anchor
 * at the top left so the title bar stays reachable even when full containment is impossible. */
export function containPlacement(p: Placement, viewW: number, viewH: number, scale: number, reserveBottom: number): Placement {
  const usableH = viewH - reserveBottom;
  return {
    x: Math.max(0, Math.min(p.x, Math.floor(viewW - DESIGN_W * scale))),
    y: Math.max(0, Math.min(p.y, Math.floor(usableH - DESIGN_H * scale))),
  };
}
