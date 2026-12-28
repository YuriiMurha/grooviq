// Device coordinates are relative to the space below the transport.

/** The synth and sampler editors' design size, CSS px, title bar included. */
export const DESIGN_W = 880;
export const DESIGN_H = 520;
// At 900 × 560 the toolbar, hint bar and gutters leave this much space at full text size.
const COMPACT_H = 464;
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
export function fitScale(viewW: number, viewH: number, reserveBottom: number, frameHeight = DESIGN_H): number {
  const usableH = viewH - reserveBottom;
  const s = Math.min(1, (viewW - 2 * MARGIN_X) / DESIGN_W, (usableH - 2 * MARGIN_Y) / frameHeight);
  return Math.max(0.25, s);
}

export interface DeviceViewport {
  w: number;
  h: number;
  reserveBottom: number;
  scale: number;
  frameHeight: number;
}

/** Shorten the flexible graph areas before shrinking text and controls. */
export function deviceViewport(w: number, height: number, top: number, reserveBottom: number) {
  const h = Math.max(0, height - top);
  const room = h - reserveBottom - 2 * MARGIN_Y;
  const frameHeight = Math.max(COMPACT_H, Math.min(DESIGN_H, Math.floor(room)));
  return { w, h, top, reserveBottom, frameHeight, scale: fitScale(w, h, reserveBottom, frameHeight) };
}

function contain(place: Placement, { w, h, reserveBottom, scale, frameHeight }: DeviceViewport): Placement {
  return containPlacement(place, w, h, scale, reserveBottom, frameHeight);
}

function diagonal(view: DeviceViewport, step: number): Placement {
  return contain({
    x: Math.round((view.w - DESIGN_W * view.scale) / 2) + step * CASCADE,
    y: Math.round((view.h - view.reserveBottom - view.frameHeight * view.scale) / 2) + step * CASCADE,
  }, view);
}

function* cascadePlacements(view: DeviceViewport, belowRow = 0): Generator<Placement, void> {
  const { w, h, scale, reserveBottom } = view;
  const freeX = w - DESIGN_W * scale;
  const freeY = h - reserveBottom - view.frameHeight * scale;
  if (freeX < 0 || freeY < 0) return;
  const centerX = Math.round(freeX / 2);
  const centerY = Math.round(freeY / 2);

  const maxX = Math.floor(freeX);
  const maxY = Math.floor(freeY);
  const lastDiagonalIndex = Math.ceil(Math.max(maxX - centerX, maxY - centerY) / CASCADE);

  // Reserve an exposed title-bar strip for each of the first four openings.
  const lastProtectedStep = 3;
  const verticalSlack = maxY - centerY;
  const diagonalHasClearance = maxX - centerX >= (lastProtectedStep - 1) * CASCADE + MARGIN_X;
  const reserveClearance = !diagonalHasClearance && maxX >= 2 * MARGIN_X && verticalSlack >= MARGIN_Y;
  const lastStep = reserveClearance ? Math.max(lastDiagonalIndex, lastProtectedStep) : lastDiagonalIndex;
  const key = ({ x, y }: Placement) => y * (maxX + 1) + x;
  const used = new Set<number>();
  for (let step = 0; step <= lastStep; step++) {
    const place = diagonal(view, step);
    place.y = Math.min(maxY, Math.max(place.y, belowRow));
    if (reserveClearance && step <= lastProtectedStep) {
      if (maxY - Math.max(centerY, belowRow) >= lastProtectedStep * MARGIN_Y) {
        place.y = Math.min(place.y, maxY - (lastProtectedStep - step) * MARGIN_Y);
      } else if (step === 0) {
        place.y = Math.min(place.y, maxY - MARGIN_Y);
      } else {
        // With less height, put the next bars at the right and left edges, then between them.
        place.y = maxY;
        if (step === 2) place.x = 0;
        if (step === 3) place.x = centerX;
      }
    }
    const position = key(place);
    if (used.has(position)) continue;
    used.add(position);
    yield place;
  }

  // Wrap through the remaining spaced positions, starting along the bottom edge.
  const columnStep = Math.min(CASCADE, Math.max(1, Math.floor(maxX / 2)));
  const lastColumn = Math.ceil(maxX / columnStep);
  const lastRow = Math.ceil(maxY / CASCADE);
  for (let row = 0; row <= lastRow; row++) {
    const y = Math.max(0, maxY - row * CASCADE);
    for (let column = 0; column <= lastColumn; column++) {
      const x = Math.min(maxX, column * columnStep);
      if (used.has(key({ x, y }))) continue;
      yield { x, y };
    }
  }
}

function samePlace(a: Placement, b: Placement): boolean {
  return a.x === b.x && a.y === b.y;
}

function reachableBars(places: readonly Placement[], view: DeviceViewport): boolean[] {
  const { w, h, scale, reserveBottom } = view;
  const width = DESIGN_W * scale;
  const height = view.frameHeight * scale;
  return places.map(({ x, y }, i) => {
    // The top gutter and the two side gutters of the title bar are free of controls.
    // Leaving one strip exposed avoids layouts with different origins but no usable grip.
    const left = Math.max(x + MARGIN_X, 0);
    const right = Math.min(x + width - MARGIN_X, w);
    const sideTop = y + 16 * scale;
    const sideBottom = y + 24 * scale;
    const strips = [
      { left: x, right: x + MARGIN_X, top: sideTop, bottom: sideBottom },
      { left: x + width - MARGIN_X, right: x + width, top: sideTop, bottom: sideBottom },
    ];
    if (right - left >= MARGIN_X) strips.push({ left, right, top: y, bottom: y + MARGIN_Y });
    const occluders = places.slice(i + 1);
    return strips.some((strip) =>
      strip.left >= 0 && strip.right <= w &&
      strip.top >= 0 && strip.bottom <= h - reserveBottom &&
      occluders.every((above) =>
        above.x >= strip.right || above.x + width <= strip.left ||
        above.y >= strip.bottom || above.y + height <= strip.top,
      ),
    );
  });
}

function allReachable(places: readonly Placement[], view: DeviceViewport) {
  return reachableBars(places, view).every(Boolean);
}

/** Opens above the current stack, preserving each title bar that can already be grabbed. */
export function openingPlacement(stack: readonly Placement[], view: DeviceViewport, rowBottom?: number): Placement {
  // Keep the original stagger when the only spare height is the two gutters.
  const spareHeight = view.h - view.reserveBottom - DESIGN_H * view.scale;
  // Keep the stagger going down even if the next opener is higher up the rack.
  const belowRow = rowBottom !== undefined && spareHeight > 2 * MARGIN_Y
    ? Math.max(Math.ceil(rowBottom), ...stack.map(({ y }) => y)) + MARGIN_Y : 0;
  const reachable = reachableBars(stack, view);
  let earlier: Placement | undefined;
  let unused: Placement | undefined;
  let index = 0;
  for (const candidate of cascadePlacements(view, belowRow)) {
    const slot = index++;
    if (stack.some((place) => samePlace(place, candidate))) continue;
    unused ??= candidate;
    const after = reachableBars([...stack, candidate], view);
    if (after[stack.length] && reachable.every((wasReachable, i) => !wasReachable || after[i])) {
      // Rows can put two openings directly under each other after a close.
      // Prefer a free column so raising the survivor still leaves a side grip.
      const sharedColumn = belowRow > 0 && stack.some((p) => Math.abs(p.x - candidate.x) < MARGIN_X);
      if (slot >= stack.length && !sharedColumn) return candidate;
      earlier ??= candidate;
    }
  }
  return earlier ?? unused ?? diagonal(view, stack.length);
}

/** Refit the stack from back to front without changing its stacking order. */
export function resizePlacements(stack: readonly Placement[], view: DeviceViewport): Placement[] {
  const contained = stack.map((place) => contain(place, view));
  const initiallyReachable = reachableBars(contained, view).filter(Boolean).length;
  if (initiallyReachable === stack.length) return contained;

  // Reserve still-fitting origins first, then find room for windows whose bounds moved.
  const preferred = contained.map((place, i) => ({ i, fits: samePlace(place, stack[i]) }))
    .sort((a, b) => Number(b.fits) - Number(a.fits));
  const arranged: (Placement | undefined)[] = stack.map(() => undefined);
  for (const { i } of preferred) {
    const accepts = (place: Placement) => {
      arranged[i] = place;
      return allReachable(arranged.filter((item) => item !== undefined), view);
    };
    if (accepts(contained[i])) continue;
    let placed = false;
    for (const candidate of cascadePlacements(view)) {
      if (accepts(candidate)) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      // The usual cascade can fit a compact stack that the reserved origins precluded.
      const cascade = cascadePlacements(view);
      const fallback = contained.map((place) => cascade.next().value ?? place);
      const fallbackReachable = reachableBars(fallback, view).filter(Boolean).length;
      // When the viewport is exhausted, use the cascade only if it exposes more bars.
      if (fallbackReachable < stack.length) return fallbackReachable > initiallyReachable ? fallback : contained;
      for (const { i: original } of preferred) {
        const previous = fallback[original];
        fallback[original] = contained[original];
        if (!allReachable(fallback, view)) fallback[original] = previous;
      }
      return fallback;
    }
  }
  return arranged.filter((place) => place !== undefined);
}

/** Where the `index`th open window first appears: centred, then cascading. */
export function initialPlacement(viewW: number, viewH: number, scale: number, index: number, reserveBottom: number): Placement {
  const view = { w: viewW, h: viewH, scale, reserveBottom, frameHeight: DESIGN_H };
  let remaining = index;
  for (const place of cascadePlacements(view)) {
    if (remaining === 0) return place;
    remaining--;
  }
  return diagonal(view, index);
}

/** Keeps enough of the window, and all of its title bar's height, on screen. */
export function clampPlacement(p: Placement, viewW: number, viewH: number, scale: number): Placement {
  const w = DESIGN_W * scale;
  const x = Math.min(viewW - KEEP, Math.max(KEEP - w, p.x));
  const y = Math.max(0, Math.min(viewH - KEEP * scale, p.y));
  return { x: Math.round(x), y: Math.round(y) };
}

/** Resize keeps every control visible. Below the minimum scale's physical size, anchor
 * at the top left so the title bar stays reachable even when full containment is impossible. */
export function containPlacement(p: Placement, viewW: number, viewH: number, scale: number, reserveBottom: number, frameHeight = DESIGN_H): Placement {
  const usableH = viewH - reserveBottom;
  return {
    x: Math.max(0, Math.min(p.x, Math.floor(viewW - DESIGN_W * scale))),
    y: Math.max(0, Math.min(p.y, Math.floor(usableH - frameHeight * scale))),
  };
}
