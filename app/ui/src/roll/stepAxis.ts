import { TICKS_PER_STEP } from "../rack/playheadColumn";
import type { RackLayout } from "../rack/rackLayout";
import { clampView, revealNote, scrollBy, zoomAt, type NoteBounds, type RollView } from "./view";

type Columns = Pick<RackLayout, "width" | "gap" | "steps" | "viewportWidth">;

/** A height change can reveal the focused pitch. While linked, the rack
 * still owns time even if the focused note is on a different page. */
export function resizeView(view: RollView, focus: NoteBounds | null, linked: boolean): RollView {
  const clamped = clampView(view);
  const next = focus ? revealNote(clamped, focus) : clamped;
  return linked ? { ...next, tickPx: view.tickPx, scrollTick: view.scrollTick } : next;
}

/** Match rackColumns' unrounded pitch. Its last column has no trailing gap.
 * A single step can span more pixels than the roll's independent zoom allows. */
export function alignSteps(view: RollView, columns: Columns, scrollLeft: number): RollView {
  if (!columns.steps.length || columns.viewportWidth <= 0) return view;
  const tickPx = (columns.width + columns.gap) / (columns.steps.length * TICKS_PER_STEP);
  const left = Math.max(0, Math.min(scrollLeft, columns.width - columns.viewportWidth));
  const scrollTick = left / tickPx;
  return view.tickPx === tickPx && view.scrollTick === scrollTick ? view : { ...view, tickPx, scrollTick };
}

/** Only horizontal input releases the shared axis. Vertical scrolling on a
 * short pattern must preserve the rack pitch even outside manual zoom limits. */
export function wheelView(view: RollView, dx: number, dy: number, zoomX?: number) {
  if (zoomX !== undefined && dy !== 0) {
    return { view: zoomAt(view, Math.exp(-dy * 0.002), zoomX), detached: true };
  }
  const next = scrollBy(view, dx, dy);
  if (dx !== 0) return { view: next, detached: true };
  return { view: { ...next, tickPx: view.tickPx }, detached: false };
}
