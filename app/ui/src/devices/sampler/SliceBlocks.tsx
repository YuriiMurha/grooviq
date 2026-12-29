import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Slider } from "../../kit/Slider";
import { Icon } from "../../kit/icons";
import { Menu } from "../../kit/Menu";
import { Segmented } from "../controls/Segmented";
import type { SamplerSuggestions } from "../../api/generated/contract";
import { useCuts } from "./useCuts";
import { useBlockDrag } from "./useBlockDrag";
import { useFlags } from "./useFlags";
import type { useSamplerCommands } from "../useDeviceParams";
import { subscribeThemeChange } from "../../theme/changes";
import { useBoxSize } from "../controls/gesture";
import { useDeviceScale } from "../deviceScale";
import { loadDetail } from "./blockPeaks";
import { blockColors, paintBlocks, pitchLayout, ruler, type Peaks } from "./blockPaint";
import { audibleStart, moveView, peakRange, sourceFrame, sourceIdentity, timeFrame, visibleBlocks, type FrameRange } from "./blockView";
import { WaveMarkers, type MarkerControls } from "./WaveformView";
import { gridPlan, hitStarts, sliceNumber, type BlockSound, type SliceBlock } from "./blocks";
import { noteName } from "./samplerLayout";
import "./blocks.css";

interface Props {
  command: ReturnType<typeof useSamplerCommands>;
  channel: number;
  name: string;
  sound: BlockSound;
  controls: MarkerControls;
  beats: number;
  unit: number;
  peaks: Float32Array;
  suggestions?: SamplerSuggestions | null;
  onError: (message: string) => void;
}

const seconds = (frames: number, rate: number) => (frames / rate).toFixed(3) + " s";
const pitch = (cents: number) => (cents > 0 ? "+" : "") + cents / 100 + " st";
function describe(slice: SliceBlock, reverse: boolean) {
  return ["Slice " + sliceNumber(slice), noteName(slice.key), slice.cents / 100 + " semitones",
    slice.reverse !== reverse ? "reversed" : "forward", slice.muted ? "muted" : "unmuted"].join(", ");
}

function useDetail(command: Props["command"], channel: number, sound: BlockSound, view: FrameRange, width: number, overview: Float32Array) {
  const { stamp, frames } = sound;
  const { start, end, bins } = peakRange(sound, view, width) ?? { start: 0, end: frames, bins: 0 };
  const [detail, setDetail] = useState<(Peaks & { stamp: string; bins: number }) | null>(null);
  useEffect(() => {
    if (!bins) return;
    return loadDetail(async () => {
      const result = (await command({ kind: "peaks", target: { channel, stamp }, start, end, bins }))?.result;
      if (result?.kind !== "peaks") throw Error("No detail");
      return new Float32Array(result.pairs.flat());
    }, data => setDetail(data && { start, end, bins, stamp, data }));
  }, [channel, stamp, start, end, bins, command]);
  const whole = useMemo(() => ({ start: 0, end: frames, data: overview }), [frames, overview]);
  return detail && detail.stamp === stamp && detail.start === start && detail.end === end && detail.bins === bins
    ? detail : whole;
}

const KeyStrip = memo(function KeyStrip({ slices, selected, assigned, pick, navigate, reverse }: {
  reverse: boolean;
  assigned?: string;
  navigate: (event: KeyboardEvent) => void;
  slices: readonly SliceBlock[]; selected: SliceBlock; pick: (slice: SliceBlock) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const byKey = new Map(slices.map(s => [s.key, s]));
  const last = Math.max(84, ...byKey.keys());
  const white = (key: number) => !noteName(key).includes("#");
  const count = Array.from({ length: last - 59 }, (_, i) => 60 + i).filter(white).length;
  useLayoutEffect(() => {
    const row = strip.current;
    const key = row?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!key || !row) return;
    if (key.offsetLeft < row.scrollLeft) row.scrollLeft = key.offsetLeft;
    if (key.offsetLeft + key.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = key.offsetLeft + key.offsetWidth - row.clientWidth;
    if (row.contains(document.activeElement)) key.focus({ preventScroll: true });
  }, [selected]);
  let n = 0;
  const keys = [];
  for (let key = 60; key <= last; key++) {
    const dark = !white(key);
    const slice = byKey.get(key);
    const held = selected.key === key;
    keys.push(<button type="button" className={dark ? "black" : "white"} key={key}
      style={{ left: (n - (dark ? 0.32 : 0)) * 100 / count + "%", width: (dark ? 64 : 100) / count + "%" }}
      disabled={!slice} tabIndex={held ? 0 : -1} aria-pressed={held} aria-current={slice && slice.id === assigned || undefined}
      aria-label={slice ? describe(slice, reverse) + (slice.id === assigned ? ", One plays this slice" : "") : noteName(key)}
      data-hint={slice ? `Select slice ${sliceNumber(slice)} on ${noteName(key)}.` : undefined}
      onClick={e => { e.currentTarget.focus({ preventScroll: true }); if (slice) pick(slice); }}>
      {slice && <b>{sliceNumber(slice)}</b>}{key % 12 === 0 && <span>{noteName(key)}</span>}
    </button>);
    if (!dark) n++;
  }
  return <div ref={strip} className="block-keys" role="group" aria-label="Slice keys" onKeyDown={navigate}>
    <div style={{ minWidth: count * 30 }}>{keys}</div>
  </div>;
});

function returnFocus(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement !== button) return;
    const left = button.previousElementSibling;
    const flag = button.classList.contains("block-flag") && left instanceof HTMLButtonElement ? left : null;
    (flag ?? button.closest(".block-chart")?.querySelector<HTMLElement>(".block-surface"))?.focus({ preventScroll: true });
  };
}

const TimingFlag = memo(function TimingFlag({ slice, rate, left, width, busy, dim, handlers }: {
  dim: boolean;
  slice: SliceBlock; rate: number; left: number; width: number; busy: boolean; handlers: ReturnType<typeof useFlags>["handlers"];
}) {
  return <button ref={returnFocus} type="button" className="block-flag" style={{ left, width, opacity: dim ? 0.35 : 1 }}
    aria-label={`Join slice ${sliceNumber(slice)} to the left or drag to move timing, ${seconds(slice.trigger, rate)}`}
    aria-disabled={busy} data-hint="Click to join left. Drag for timing, Alt for free movement. Arrows move, Shift moves 1 ms."
    {...handlers(slice)} />;
});

const SliceHit = memo(function SliceHit({ slice, left, top, width, height, selected, reverse, pick }: {
  slice: SliceBlock; left: number; top: number; width: number; height: number; selected: boolean;
  reverse: boolean; pick: (slice: SliceBlock) => void;
}) {
  return <button type="button" tabIndex={-1} aria-pressed={selected} aria-label={describe(slice, reverse)}
    data-backward={(slice.reverse !== reverse && width < 44) || undefined} data-tall={height > 55 || undefined}
    className="slice-hit" onClick={() => pick(slice)} style={{ left, top, width, height }}>
    {width >= 20 && height >= 28 && <b>{sliceNumber(slice)}{slice.reverse !== reverse && width >= 44 && " ←"}</b>}
    {width >= 70 && slice.cents !== 0 && height > 36 && <span>{pitch(slice.cents)}</span>}
  </button>;
});

export function SliceBlocks({ channel, command, name, sound, controls, beats, unit, peaks, suggestions, onError }: Props) {
  const { frames, rate, slices } = sound;
  const { reverse } = controls.region;
  const cuts = useCuts(sound, channel, command, onError, !!controls.busy);
  const surface = useRef<HTMLDivElement>(null);
  const { w, h } = useBoxSize(surface);
  const hits = useMemo(() => suggestions?.hits.filter(hit => hit.frame > 0 && audibleStart(sound, hit.frame)) ?? [], [suggestions, sound]);
  const total = hits.length;
  const amount = useBlockDrag<{ pointer: number; count: number }>(JSON.stringify([sourceIdentity(sound.stamp), w, total > 1]));
  const current = slices.length - 1;
  const matched = current && current <= total && hitStarts(hits, current).every((at, i) => slices[i].start === at);
  const sent = cuts.released?.gesture;
  const previewCount = amount.draft?.count ?? (sent?.type === "hits" ? sent.starts.length - 1 : undefined);
  const count = Math.min(total, previewCount ?? (matched ? current : total));
  const proposal = useMemo(() => previewCount !== undefined ? hitStarts(hits, count).slice(1) : null, [hits, previewCount, count]);
  const marks = proposal ?? hits.map(hit => hit.frame);
  const grids = useMemo(() => ([4, 8, 16] as const).map(n => {
    const { count, fits } = gridPlan(sound, n);
    return { action: String(n), label: `1/${n} · ${count} ${count === 1 ? "slice" : "slices"}`, icon: "grid-2x2" as const,
      disabled: cuts.busy || !fits, hint: fits ? undefined : count === 1 ? "Too short for this grid." : "This grid would exceed 64 slices." };
  }), [sound, cuts.busy]);
  const applyHits = (n: number) => cuts.act({ type: "hits", starts: hitStarts(hits, n) });
  const release = (pointer: number) => {
    const draft = amount.finish(pointer);
    if (draft && draft.count !== (matched ? current : total)) applyHits(draft.count);
  };
  const [knife, setKnife] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const colors = useRef<ReturnType<typeof blockColors> | null>(null);
  const scale = useDeviceScale() * (window.devicePixelRatio || 1);
  const [view, setView] = useState({ start: 0, end: frames });
  const [id, setId] = useState(sound.playback.mode === "one" ? sound.playback.id : slices[0].id);
  const selected = slices.find(s => s.id === id) ?? slices[0];
  const index = slices.indexOf(selected);
  const span = view.end - view.start;
  const flags = useFlags(sound, view, w, cuts.busy || !!amount.draft, cuts.act, cuts.released);
  const { picture } = flags;
  const zoom = frames / span;
  const { size, center } = useMemo(() => pitchLayout(h), [h]);
  const ticks = useMemo(() => ruler(view, w, rate * 60 / sound.bpm * 4 / unit, beats), [view, w, rate, sound.bpm, unit, beats]);
  const blocks = useMemo(() => visibleBlocks(picture, view, w).map(b =>
    ({ ...b, top: center(b.slice.cents) - size / 2, height: size })), [picture, view, w, center, size]);
  const loaded = useDetail(command, channel, sound, view, w * scale, peaks);
  const moving = picture !== sound;
  const position = (source: number) => (timeFrame(picture, source * frames) - view.start) / span;
  const source = (x: number) => sourceFrame(sound, view.start + x * span) / frames;
  const reveal = (value: number) => {
    const x = position(value);
    if (x < 0 || x > 1) setView(moveView(view, frames, x - 0.5));
  };
  const a = position(controls.region.start) * w, b = position(controls.region.end) * w;
  const start = Math.min(a, b), end = Math.max(a, b);
  useLayoutEffect(() => {
    const detail = moving ? { start: 0, end: frames, data: peaks } : loaded;
    const node = canvas.current!;
    const draw = (refresh: boolean) => {
      // Reading computed colours after moving a grip forces synchronous layout.
      if (refresh || !colors.current) colors.current = blockColors(node);
      paintBlocks(node, w, h, scale, ticks, blocks, detail, { start, end }, colors.current);
    };
    draw(false);
    return subscribeThemeChange(() => draw(true));
  }, [w, h, scale, ticks, blocks, moving, frames, peaks, loaded, start, end]);

  useEffect(() => {
    const el = surface.current!;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (flags.held || el.querySelector(".wmark.dragging")) return;
      const bounds = el.getBoundingClientRect();
      const factor = event.deltaMode === 1 ? 16 : 1;
      const zoom = event.ctrlKey || event.metaKey;
      const pan = event.shiftKey ? event.deltaY || event.deltaX : event.deltaX;
      const anchor = (event.clientX - bounds.left) / bounds.width;
      setView(v => moveView(v, frames, zoom ? 0 : pan * factor / bounds.width,
        zoom ? Math.exp(-event.deltaY * factor * 0.002) : 1, anchor));
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [frames, flags.held]);

  const choose = useCallback((slice: SliceBlock) => {
    setId(slice.id);
    const end = slices[slices.indexOf(slice) + 1]?.trigger ?? frames;
    if (slice.trigger >= view.end || end <= view.start) {
      setView(moveView(view, frames, (slice.trigger - view.start) / span));
    }
  }, [slices, frames, view, span, setView]);
  const pick = useCallback((slice: SliceBlock) => {
    surface.current?.focus({ preventScroll: true });
    choose(slice);
  }, [choose]);
  const key = useCallback((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.target as Element).closest('[role="slider"]')) return;
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: slices.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    if (slices[next]) choose(slices[next]);
  }, [index, slices, choose]);
  const timeline = useMemo(() => (
    <div className="block-ruler" role="group" aria-label="Timing flags">
      {ticks.filter(t => t.label && t.x < w - 24).map(t => <span key={t.x} aria-hidden="true" style={{ left: t.x }}>{t.label}</span>)}
      {picture.slices.slice(1).map((slice, i) => {
        const x = (slice.trigger - view.start) / span;
        if ((x < 0 || x >= 1) && flags.held !== slice.id) return null;
        const next = picture.slices[i + 2]?.trigger ?? frames;
        const width = Math.min(18, (next - slice.trigger) * w / span);
        return <TimingFlag key={slice.id} left={x * w} width={width} slice={slice} rate={rate} busy={cuts.busy}
          dim={!!proposal && !proposal.includes(slice.start)} handlers={flags.handlers} />;
      })}
    </div>
  ), [ticks, w, picture.slices, view.start, span, frames, flags.held, flags.handlers, rate, cuts.busy, proposal]);
  const sliceHits = useMemo(() => blocks.map(({ slice, left, right, top, height }) =>
    <SliceHit key={slice.id} slice={slice} left={left} top={top} width={right - left} height={height}
      selected={selected.id === slice.id} reverse={reverse} pick={pick} />), [blocks, selected.id, reverse, pick]);
  return <section className="slice-blocks" aria-label="Blocks">
    <div className="block-bar">
      <strong title={name}>{name}</strong>
      <span className="block-duration">{seconds(frames, rate)}</span>
      <span>{slices.length === 1 ? "Uncut" : slices.length + " slices"}</span>
      <Segmented name="Slice tool" className="block-tools" options={["Select", "Cut"]} min={0} value={Number(knife)}
        icons={[<Icon name="mouse-pointer-2" />, <Icon name="scissors" />]} onChange={i => setKnife(!!i)}
        does="Select a slice or cut the wave. Hold Alt to cut without snapping." />
      <div className="block-cuts">
        <button type="button" className="dbutton" disabled={!total || cuts.busy}
          data-hint={total ? "Cut at the strongest hits." : "No detected hits. Try Grid or Cut."}
          onClick={() => applyHits(count)}>
          {suggestions === undefined ? "Finding hits…" : suggestions === null ? "Scan failed" : total ? "Hits " + count : "No hits"}
        </button>
        {total > 1 && <Slider min={1} max={total} value={count} aria-label="Hit amount" disabled={cuts.busy}
          data-hint="Choose how many hits to cut. Release to apply."
          onPointerDown={e => {
            if (e.button !== 0 || !e.isPrimary) return;
            // WebKit needs to capture its native range thumb itself.
            amount.update({ pointer: e.pointerId, count });
          }}
          onKeyDown={e => {
            if (!e.repeat && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(e.key)) amount.update({ pointer: -1, count });
          }}
          onInput={e => {
            const draft = amount.current();
            if (draft) amount.update({ ...draft, count: e.currentTarget.valueAsNumber });
          }}
          onKeyUp={() => release(-1)} onBlur={() => amount.finish(-1)}
          onPointerUp={e => release(e.pointerId)} onPointerCancel={e => amount.finish(e.pointerId)}
          onLostPointerCapture={e => amount.finish(e.pointerId)} />}
        <Menu label="Grid" title="Cut on the grid" triggerClass="dbutton" hint="Cut at equal note intervals."
          items={grids}
          onAction={n => cuts.act({ type: "grid", division: Number(n) as 4 | 8 | 16 })} onError={onError}>Grid</Menu>
        <button type="button" className="dbutton" data-hint="Remove all cuts and play the whole sound."
          disabled={slices.length === 1 || cuts.busy} onClick={() => {
            surface.current?.focus({ preventScroll: true });
            cuts.act({ type: "whole" });
          }}>Whole</button>
      </div>
      <div className="block-zoom" role="group" aria-label="Waveform zoom">
        <button type="button" aria-label="Zoom out" disabled={zoom === 1}
          onClick={() => setView(moveView(view, frames, 0, 0.5))}>−</button>
        <button type="button" aria-label="Fit whole sample" data-hint="Show the whole sample."
          onClick={() => setView({ start: 0, end: frames })}>{Number(zoom.toFixed(1))}×</button>
        <button type="button" aria-label="Zoom in" disabled={span <= 16}
          onClick={() => setView(moveView(view, frames, 0, 2))}>+</button>
      </div>
    </div>
    <div className="block-chart" data-tight={h < 74 || undefined}>
      {timeline}
      <div className="block-axis" aria-hidden="true">
        {(h < 74 ? [0] : [12, 0, -12]).map(n => <span key={n} style={{ top: center(n * 100) }}>{n > 0 ? "+" : ""}{n}</span>)}
      </div>
      <div className={knife ? "block-surface knife" : "block-surface"} ref={surface} tabIndex={0} role="group"
        aria-label={name + " slices"} data-hint={knife ? "Click to cut. Hold Alt to skip snapping."
          : "Select a slice with the arrow keys. Pinch or Ctrl/Cmd-scroll to zoom."}
        onClick={e => {
          if (!knife || !e.detail || (e.target as Element).closest("button, .wmark")) return;
          const box = e.currentTarget.getBoundingClientRect();
          e.currentTarget.focus({ preventScroll: true });
          cuts.act({ type: "knife", time: view.start + (e.clientX - box.left) * span / box.width,
            snapFrames: 6 * span / box.width, altKey: e.altKey });
        }}
        onKeyDown={key}>
        <canvas ref={canvas} role="img" aria-label={name + " waveform"} />
        <WaveMarkers host={surface} w={w} zoom={{ position, source, reveal, span: span / frames }} {...controls}
          busy={cuts.busy || !!flags.held || !!amount.draft} />
        {marks.map(frame => {
          const time = timeFrame(picture, frame);
          const x = (time - view.start) / span;
          if (x < 0 || x >= 1 || !audibleStart(picture, frame) || slices.some(s => s.start === frame)) return null;
          return <button key={frame} ref={returnFocus} type="button" className="block-suggestion" style={{ left: x * w }}
            aria-label={"Cut at " + seconds(time, rate)} aria-disabled={cuts.busy}
            data-hint="Cut at this hit. The other dashed marks stay suggestions."
            onClick={e => { e.currentTarget.focus(); cuts.act({ type: "cut", frame }); }} />;
        })}
        {sliceHits}
      </div>
      <Slider className="block-scroll" min={0} max={frames - span} value={view.start}
        aria-label="Scroll waveform" disabled={zoom === 1} aria-valuetext={seconds(view.start, rate)}
        onChange={e => setView(moveView(view, frames, (e.target.valueAsNumber - view.start) / span))} />
    </div>
    <div className="block-detail" role="status" aria-label={describe(selected, reverse)}>
      <b>Slice {sliceNumber(selected)}</b><strong>{noteName(selected.key)}</strong>
      <span>{seconds(selected.start, rate)} – {seconds(slices[index + 1]?.start ?? frames, rate)}</span>
      <span>{pitch(selected.cents)}</span>{selected.reverse !== reverse && <span>Reversed</span>}{selected.muted && <span>Muted</span>}
      {!!suggestions?.omitted && <span>Only the 63 strongest hits are marked.</span>}
      {suggestions === null && <span>Couldn't find hits. Cut by hand or use Grid.</span>}
    </div>
    <KeyStrip slices={slices} selected={selected} pick={choose} navigate={key} reverse={reverse}
      assigned={sound.playback.mode === "one" ? sound.playback.id : undefined} />
    {cuts.question}
  </section>;
}
