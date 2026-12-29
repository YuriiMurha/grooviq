import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { ProjectView } from "../api/project";
import { EDGE, rackColumns } from "../rack/rackLayout";
import { soundName, type Sound } from "./browser";
import type { SoundPlacement } from "./useSoundPlacement";
import "./waiting.css";

type Props = {
  children?: ReactNode;
  sounds: SoundPlacement;
  view: ProjectView;
  rows: RefObject<HTMLDivElement | null>;
  grid: RefObject<HTMLDivElement | null>;
};

export function WaitingRow(props: Props) {
  const { preview, waiting } = props.sounds;
  const target = useSyncExternalStore(preview.subscribe, preview.snapshot);
  const rack = target?.clip || target?.offTrack ? null : target;
  const sound = rack?.sound ?? waiting;
  if (!sound && !props.children) return null;
  return <Strip {...props} waiting={sound} preview={rack} />;
}

function Strip({ sounds, view, rows, grid, waiting, preview, children }: Props & {
  waiting: Sound | null; preview: { step?: number } | null;
}) {
  const { model } = sounds;
  const [step, setStep] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const focused = Math.min(step, view.pattern.steps - 1);
  const columns = rackColumns(width, view.pattern.steps);
  const hasRows = view.channels.length > 0;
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
    const sync = () => { if (canvas) strip.scrollLeft = canvas.scrollLeft; };
    const back = () => { if (canvas) canvas.scrollLeft = strip.scrollLeft; };
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    if (names) observer.observe(names);
    if (canvas) observer.observe(canvas);
    measure();
    sync();
    canvas?.addEventListener("scroll", sync);
    strip.addEventListener("scroll", back);
    return () => {
      observer.disconnect();
      canvas?.removeEventListener("scroll", sync);
      strip.removeEventListener("scroll", back);
    };
  }, [grid, rows, hasRows]);
  const name = waiting ? soundName(waiting.name) : undefined;
  const hit = (index: number) => {
    if (!waiting) return sounds.focusBrowser.current?.();
    const project = model.host.current();
    if (!project) return;
    void model.place({ project, sound: waiting, destination: {
      kind: "hit", step: index, pattern: { generation: view.generation, patternId: view.pattern.id, revision: view.notesRevision },
    } });
  };
  return <div ref={row} className="waiting-row" role="group" aria-label={waiting ? "Waiting sound" : "New channel"}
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
        onClick={() => {
          flushSync(() => model.putBack(waiting));
          row.current?.querySelector<HTMLButtonElement>(".add-channel")?.focus({ preventScroll: true });
        }}>Put back</button>}
    </div> : children}
    <div className="waiting-grid" ref={viewport} data-hint={waiting ? undefined : "Open Sounds to choose a sound, or drop one here."}>
      <div style={{ width: columns.width }}>
        {columns.steps.map(({ left, width }, i) => <button key={i} data-waiting-step={i} data-preview={preview?.step === i || undefined} style={{ left, width }} type="button"
          aria-label={waiting ? `Add ${name} at step ${i + 1}` : `Open Sounds at step ${i + 1}`} tabIndex={i === focused ? 0 : -1}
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
      </div>
    </div>
  </div>;
}
