import { captureRollPointer, registerRollCancellation } from "./cancelGesture";
import { isProjectReplacing } from "../project/replacement";
import type { PatternStamp } from "../api/patterns";
import { useCallback, useEffect, useRef, type PointerEvent, type RefObject } from "react";
import type { CommitQueue } from "./commitQueue";
import { FALLBACK } from "../rack/palette";
import { subscribePixelRatioChange, subscribeThemeChange } from "../ui/signals";
import { readRollPalette, type RollPalette } from "./glRoll";
import type { NoteStore } from "./noteStore";
import { laneEdit, laneSet, velocityAt } from "./velocity";
import type { RollView } from "./view";

/** How far from a bar's top the pointer still grabs it, in CSS pixels. */
const REACH_PX = 4;
const BAR_PX = 3;

interface Props {
  store: NoteStore;
  queue: CommitQueue;
  channel: number | null;
  /** The roll's view: the lane scrolls and zooms with it. */
  view: RefObject<RollView>;
  viewChangedRef: RefObject<(() => void) | null>;
  /** The channel's ink, 0..5. */
  ink: number;
}

/** The velocity lane under the roll: one bar per note, as tall as its velocity. Dragging sets
 * the selected notes' velocity to the pointer's height (or paints the bars passed over when
 * nothing is selected) and commits once, when the pointer lets go. */
export function VelocityLane({ store, queue, channel, view, viewChangedRef, ink }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const live = useRef({ channel, ink });
  /** A drag under way: the velocities it shows, and the project it started in (its edit is that
   * project's, and is dropped if another replaced it). */
  const drag = useRef<{
    values: Map<number, number>; origin: PatternStamp; surface: HTMLCanvasElement; pointerId: number;
  } | null>(null);
  const drawFrame = useRef<(() => void) | null>(null);
  const clearDrag = useCallback(() => {
    if (!drag.current) return false;
    drag.current = null;
    drawFrame.current?.();
    return true;
  }, []);
  useEffect(() => registerRollCancellation(clearDrag, drag), [clearDrag]);
  useEffect(() => {
    live.current = { channel, ink };
    drawFrame.current?.();
  }, [channel, ink]);

  useEffect(() => {
    const el = canvas.current;
    const box = wrap.current;
    if (!el || !box) return;
    const ctx = el.getContext("2d", { alpha: false });
    if (!ctx) return;
    let colours: RollPalette;
    let dpr = 1;
    let width = 0;
    let height = 0;
    let raf: number | null = null;
    const schedule = () => {
      if (raf === null) raf = requestAnimationFrame(frame);
    };
    const refreshPalette = () => {
      colours = readRollPalette(document.documentElement);
      schedule();
    };
    const css = (c: number[]) => `rgb(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)})`;
    const frame = () => {
      raf = null;
      if (canvas.current !== el || width <= 0 || height <= 0) return;
      const v = view.current;
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr);
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = css(colours.outside);
      ctx.fillRect(0, 0, width, height);
      // Guides at full, half and silent.
      ctx.fillStyle = css([0.2, 0.22, 0.34]);
      for (const f of [0, 0.5]) ctx.fillRect(0, f * height, width, 1);
      const { channel: ch, ink: own } = live.current;
      if (ch === null) return;
      const preview = drag.current?.values;
      const colour = colours.inks[own] ?? FALLBACK;
      const lastTick = v.scrollTick + width / v.tickPx;
      for (let i = 0; i < store.count; i++) {
        if (store.channels[i] !== ch) continue;
        const tick = store.ticks[i];
        if (tick > lastTick || tick + BAR_PX / v.tickPx < v.scrollTick) continue;
        const velocity = preview?.get(store.ids[i]) ?? store.velocities[i];
        const top = (1 - Math.min(1, Math.max(0, velocity))) * height;
        ctx.fillStyle = css(store.selected[i] ? colours.select : colour);
        ctx.fillRect((tick - v.scrollTick) * v.tickPx, top, BAR_PX, height - top);
      }
    };
    drawFrame.current = schedule;
    viewChangedRef.current = schedule;
    refreshPalette();
    const unsubscribeTheme = subscribeThemeChange(refreshPalette);
    const unsubscribeDpr = subscribePixelRatioChange((ratio) => {
      dpr = ratio;
      schedule();
    });
    const unsubscribeStore = store.subscribe(schedule);
    const ro = new ResizeObserver(() => {
      width = box.clientWidth;
      height = box.clientHeight;
      schedule();
    });
    ro.observe(box);
    return () => {
      drawFrame.current = null;
      viewChangedRef.current = null;
      unsubscribeTheme();
      unsubscribeDpr();
      unsubscribeStore();
      if (raf !== null) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [store, view, viewChangedRef]);

  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const v = view.current;
    return { tick: v.scrollTick + (e.clientX - rect.left) / v.tickPx, value: velocityAt(e.clientY - rect.top, rect.height) };
  };
  const apply = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    const ch = live.current.channel;
    if (!d || ch === null) return;
    const p = point(e);
    laneSet(store, ch, p.tick, p.value, REACH_PX / view.current.tickPx, d.values);
    drawFrame.current?.();
  };

  return (
    <div className="roll-lane">
      <div className="roll-lane-gutter" aria-hidden="true">
        Velocity
      </div>
      <div className="roll-lane-wrap" ref={wrap}>
        <canvas
          ref={canvas}
          className="roll-lane-canvas"
          aria-label="Velocity lane"
          data-hint="Drag to set the velocity of the selected notes. With none selected, drag across the bars to paint them."
          onPointerDown={(e) => {
            if (e.button !== 0 || drag.current || isProjectReplacing()) return;
            e.preventDefault();
            if (!captureRollPointer(e.currentTarget, e.pointerId)) return;
            drag.current = { values: new Map(), origin: queue.stamp(), surface: e.currentTarget, pointerId: e.pointerId };
            apply(e);
          }}
          onPointerMove={(e) => drag.current?.pointerId === e.pointerId && apply(e)}
          onPointerUp={(e) => {
            const d = drag.current;
            if (!d || d.pointerId !== e.pointerId) return;
            if (!queue.accepts(d.origin)) { clearDrag(); return; }
            apply(e);
            clearDrag();
            const edit = laneEdit(store, d.values);
            if (edit) queue.commit(edit, d.origin);
          }}
        />
      </div>
    </div>
  );
}
