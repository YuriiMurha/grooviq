import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import type { ProjectView } from "../api/project";
import { EDGE, rackColumns } from "../rack/rackLayout";
import { soundName } from "./browser";
import type { SoundPlacement } from "./useSoundPlacement";
import "./waiting.css";

export type RackSounds = Pick<SoundPlacement, "model" | "waiting" | "preview" | "focusBrowser" | "reveal">;

type Props = {
  children?: ReactNode;
  sounds: RackSounds;
  view: ProjectView;
  rows: RefObject<HTMLDivElement | null>;
  grid: RefObject<HTMLDivElement | null>;
};

export function WaitingRow({ sounds, view, rows, grid, children }: Props) {
  const { model, preview: drag, reveal } = sounds;
  const target = useSyncExternalStore(drag.subscribe, drag.snapshot);
  const preview = target?.clip || target?.swap || target?.offTrack ? null : target;
  const waiting = preview?.sound ?? sounds.waiting;
  const footer = !!children;
  const visible = footer || !!waiting;
  const [step, setStep] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const focused = Math.min(step, view.pattern.steps - 1);
  const columns = rackColumns(width, view.pattern.steps);
  const hasRows = view.channels.length > 0;
  const hintId = useId();
  const last = view.channels.at(-1)?.id;
  // Track focus before unmount. If a folder disappears the browser can already
  // have focused Add folder by the time this layout effect runs.
  const origin = useRef<{ button: HTMLElement; last?: number } | null>(null);
  useLayoutEffect(() => {
    const from = origin.current;
    if (!from || from.button.isConnected) return;
    origin.current = null;
    if (waiting) return;
    // The channel can arrive one render before the waiting pick clears.
    const added = last !== undefined && last !== from.last && last === reveal;
    const destination = added
      ? rows.current?.lastElementChild?.querySelector<HTMLButtonElement>(".channel-name")
      : row.current?.querySelector<HTMLButtonElement>(".add-channel") ??
        rows.current?.querySelector<HTMLButtonElement>('.channel-name[aria-current="true"]');
    destination?.focus({ preventScroll: !added && footer });
  }, [waiting, last, reveal, rows, footer]);

  useLayoutEffect(() => {
    const strip = viewport.current;
    const element = row.current;
    const names = rows.current;
    const canvas = grid.current;
    if (!strip || !element) return;
    const measure = () => {
      if (names) element.style.setProperty("--name-width", names.offsetWidth + "px");
      else element.style.removeProperty("--name-width");
      setWidth(canvas ? canvas.clientWidth - 2 * EDGE : strip.clientWidth);
    };
    // Each side reports the position it was given later. By then the person can have scrolled on,
    // so only a position that isn't the shared one counts as a new scroll.
    let shared = canvas?.scrollLeft ?? 0;
    const mirror = (from: HTMLElement, to: HTMLElement | null) => {
      if (!to || from.scrollLeft === shared) return;
      shared = from.scrollLeft;
      to.scrollLeft = shared;
    };
    const sync = () => { if (canvas) mirror(canvas, strip); };
    const back = () => mirror(strip, canvas);
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    if (names) observer.observe(names);
    if (canvas) observer.observe(canvas);
    measure();
    // Only a measured row can reach the grid's position.
    if (canvas) strip.scrollLeft = shared;
    canvas?.addEventListener("scroll", sync);
    strip.addEventListener("scroll", back);
    return () => {
      observer.disconnect();
      canvas?.removeEventListener("scroll", sync);
      strip.removeEventListener("scroll", back);
    };
  }, [grid, rows, hasRows, footer, visible]);
  if (!visible) return null;
  const name = waiting ? soundName(waiting.name) : undefined;
  const hit = (index: number) => {
    if (!waiting) return;
    const project = model.host.current();
    if (!project) return;
    void model.place({ project, sound: waiting, destination: {
      kind: "hit", step: index, pattern: { generation: view.generation, patternId: view.pattern.id, revision: view.notesRevision },
    } });
  };
  const strip = <div ref={row} className="waiting-row" role="group" aria-label={waiting ? "Waiting sound" : "New channel"}
    onFocusCapture={event => { if (waiting) origin.current = { button: event.target, last }; }}
    onBlurCapture={() => { origin.current = null; }}
    onKeyDown={event => { if (event.key === " ") event.stopPropagation(); }}
    onKeyUp={event => { if (event.key === " ") event.stopPropagation(); }}>
    {waiting ? <div className="waiting-plate">
      <button className="waiting-name" type="button" title={name} data-preview={preview && preview.step === undefined || undefined}
        data-hint={`Add ${name} as a channel without a hit.`}
        onKeyDown={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
        onClick={event => {
          const project = model.host.current();
          if (project && event.detail <= 1) void model.place({ project, sound: waiting, destination: { kind: "append" } });
        }}>{name}</button>
      {!preview && <button className="waiting-back" type="button" aria-label={`Put ${name} back`}
        onClick={event => {
          event.currentTarget.focus({ preventScroll: true });
          model.putBack(waiting);
        }}>Put back</button>}
    </div> : children}
    <div className="waiting-axis">
      <div className="waiting-grid" ref={viewport}>
        {waiting ? <div style={{ width: columns.width }}
          data-waiting-owner={[view.generation, view.pattern.id, waiting.root, waiting.revision, waiting.id].join(":")}>
          {columns.steps.map(({ left, width }, i) => <button key={i} data-waiting-step={i} data-preview={preview?.step === i || undefined} style={{ left, width }} type="button"
            data-hint={`Add ${name} at step ${i + 1}.`}
            aria-label={`Add ${name} at step ${i + 1}`} tabIndex={i === focused ? 0 : -1}
            onClick={event => { if (event.detail <= 1) hit(i); }}
            onFocus={() => {
              setStep(i);
              // A pending grid scroll event must not undo the newer key press.
              const strip = viewport.current;
              if (!strip) return;
              if (left < strip.scrollLeft) strip.scrollLeft = left;
              if (left + width > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left + width - strip.clientWidth;
              if (grid.current) grid.current.scrollLeft = strip.scrollLeft;
            }}
            onKeyDown={event => {
              const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: view.pattern.steps - 1 }[event.key];
              if (next === undefined) {
                if (event.repeat && (event.key === " " || event.key === "Enter")) event.preventDefault();
                return;
              }
              event.preventDefault();
              (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
            }} />)}
        </div> : <button className="waiting-open" type="button" style={{ width: columns.width }}
          aria-label={hasRows ? "Open Sounds" : undefined} aria-labelledby={hasRows ? undefined : hintId}
          data-hint="Open Sounds to choose a sound, or drop one here." onClick={() => sounds.focusBrowser.current?.()}>
          {columns.steps.map(({ left, width }, i) =>
            <span key={i} aria-hidden="true" data-waiting-step={i} style={{ left, width }} />)}
        </button>}
      </div>
      {!waiting && !hasRows && <span id={hintId} className="waiting-hint">Pick a sound, or drop one here</span>}
    </div>
  </div>;
  return footer ? <footer className="rack-foot">{strip}</footer> : strip;
}
