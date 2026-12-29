import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ProjectView } from "../api/project";
import { EDGE, rackColumns } from "../rack/rackLayout";
import { soundName, type Sound } from "./browser";
import type { SoundPlacement } from "./useSoundPlacement";
import "./waiting.css";

type Props = {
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
  return sound && <Strip {...props} waiting={sound} preview={rack} />;
}

function Strip({ sounds, view, rows, grid, waiting, preview }: Props & {
  waiting: Sound; preview: { step?: number } | null;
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
  const name = soundName(waiting.name);
  const hit = (index: number) => {
    const project = model.host.current();
    if (!project) return;
    void model.place({ project, sound: waiting, destination: {
      kind: "hit", step: index, pattern: { generation: view.generation, patternId: view.pattern.id, revision: view.notesRevision },
    } });
  };
  return <div ref={row} className="waiting-row" role="group" aria-label="Waiting sound"
    onKeyDown={event => { if (event.key === " ") event.stopPropagation(); }}
    onKeyUp={event => { if (event.key === " ") event.stopPropagation(); }}>
    <button className="waiting-name" type="button" title={name} data-preview={preview && preview.step === undefined || undefined}
      onKeyDown={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
      onClick={event => {
        const project = model.host.current();
        if (project && event.detail <= 1) void model.place({ project, sound: waiting, destination: { kind: "append" } });
      }}>{name}</button>
    <div className="waiting-grid" ref={viewport}>
      <div style={{ width: columns.width }}>
        {columns.steps.map(({ left, width }, i) => <button key={i} data-waiting-step={i} data-preview={preview?.step === i || undefined} style={{ left, width }} type="button"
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
      </div>
    </div>
  </div>;
}
