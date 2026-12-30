import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Slider } from "../../kit/Slider";
import { Icon } from "../../kit/icons";
import { Menu } from "../../kit/Menu";
import { Segmented } from "../controls/Segmented";
import type { SamplerSuggestions } from "../../api/generated/contract";
import { useCuts } from "./useCuts";
import { useBlockDrag } from "./useBlockDrag";
import { useFlags } from "./useFlags";
import { useShape } from "./useShape";
import { ShapeStrip } from "./ShapeStrip";
import { PreviewLine } from "./PreviewLine";
import type { PreviewCursor } from "./usePreview";
import type { useSamplerCommands } from "../useDeviceParams";
import { subscribeThemeChange } from "../../theme/changes";
import { useBoxSize } from "../controls/gesture";
import { useDeviceScale } from "../deviceScale";
import { loadDetail } from "./blockPeaks";
import { blockColors, paintBlocks, pitchLayout, ruler, type Peaks } from "./blockPaint";
import { audibleStart, moveView, peakRanges, sourceFrame, sourceIdentity, timeFrame, visibleBlocks, type FrameRange } from "./blockView";
import { WaveMarkers, type MarkerControls } from "./WaveformView";
import { gridPlan, hitStarts, predictRecut, replacementStarts, sliceNumber, tighten, type BlockSound, type SliceBlock } from "./blocks";
import { noteName } from "./samplerLayout";
import "./blocks.css";

interface Props {
  command: ReturnType<typeof useSamplerCommands>;
  channel: number;
  cursor: PreviewCursor;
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
  const key = useMemo(() => JSON.stringify(peakRanges(sound, view, width)), [sound, view, width]);
  const [detail, setDetail] = useState<{ stamp: string; key: string; ranges: Peaks[] } | null>(null);
  useEffect(() => {
    const plan: ReturnType<typeof peakRanges> = JSON.parse(key);
    if (!plan.length) return;
    return loadDetail(async live => {
      const ranges: Peaks[] = [];
      for (const range of plan) {
        if (!live()) break;
        const result = (await command({ kind: "peaks", target: { channel, stamp }, ...range }))?.result;
        if (result?.kind !== "peaks") throw Error("No detail");
        ranges.push({ ...range, data: new Float32Array(result.pairs.flat()) });
      }
      return ranges;
    }, ranges => setDetail(ranges && { stamp, key, ranges }));
  }, [channel, stamp, key, command]);
  const whole = useMemo(() => [{ start: 0, end: frames, data: overview }], [frames, overview]);
  return detail && detail.stamp === stamp && detail.key === key ? detail.ranges : whole;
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

const TimingFlag = memo(function TimingFlag({ slice, rate, left, width, busy, dim, conflict, handlers, returnFocus }: {
  returnFocus: React.RefCallback<HTMLButtonElement>;
  conflict: boolean;
  dim: boolean;
  slice: SliceBlock; rate: number; left: number; width: number; busy: boolean; handlers: ReturnType<typeof useFlags>["handlers"];
}) {
  return <button ref={returnFocus} data-flag={slice.id} type="button" className="block-flag" style={{ left, width, opacity: dim ? 0.35 : 1 }}
    data-conflict={conflict || undefined} aria-description={conflict ? "Cannot move this hit to the grid." : undefined}
    aria-label={`Join slice ${sliceNumber(slice)} to the left or drag to move timing, ${seconds(slice.trigger, rate)}`}
    aria-disabled={busy} data-hint="Click to join left. Drag for timing, Alt for free movement. Arrows move, Shift moves 1 ms."
    {...handlers(slice)} />;
});

const SliceHit = memo(function SliceHit({ slice, left, top, width, height, selected, reverse, pick, down, cut }: {
  cut: boolean;
  down: ReturnType<typeof useShape>["down"];
  slice: SliceBlock; left: number; top: number; width: number; height: number; selected: boolean;
  reverse: boolean; pick: (slice: SliceBlock) => void;
}) {
  const fill = Math.min(1, slice.gain) * (height - (height > 55 ? 20 : 14));
  return <button type="button" tabIndex={-1} aria-pressed={selected} aria-label={describe(slice, reverse)}
    data-hint={cut ? "Drag the block for pitch, the grip for level. Higher is also shorter with timing Off." : "Use Hits, Grid or Cut to make slices."}
    onPointerDown={e => { if (e.button === 0) { pick(slice); down(e, slice, height); } }}
    data-backward={(slice.reverse !== reverse && width < 44) || undefined} data-tall={height > 55 || undefined}
    className="slice-hit" onClick={() => pick(slice)} style={{ left, top, width, height }}>
    {width >= 20 && height >= 28 && <b>{sliceNumber(slice)}{slice.reverse !== reverse && width >= 44 ? " ←" : cut && width >= 90 ? " ↕" : ""}</b>}
    {width >= 70 && slice.cents !== 0 && height > 36 && <span>{pitch(slice.cents)}</span>}
    {cut && height >= 28 && width >= 34 && <i data-level="" aria-hidden="true" style={{ bottom: Math.max(0, fill - 5) }} />}
  </button>;
});

export function SliceBlocks({ channel, command, name, sound, controls, beats, unit, peaks, suggestions, onError, cursor }: Props) {
  const { frames, rate, slices } = sound;
  const { reverse } = controls.region;
  const cuts = useCuts(sound, channel, command, onError, !!controls.busy);
  const surface = useRef<HTMLDivElement>(null);
  const removed = useRef<{ id?: string; left: Element | null } | null>(null);
  const returnFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button) removed.current = { id: button.dataset.flag, left: button.previousElementSibling };
    };
  }, []);
  useLayoutEffect(() => {
    const old = removed.current;
    removed.current = null;
    if (!old || document.activeElement !== document.body) return;
    const joined = old.id && !slices.some(s => s.id === old.id);
    const left = joined && old.left instanceof HTMLButtonElement && old.left.isConnected ? old.left : null;
    (left ?? surface.current)?.focus({ preventScroll: true });
  });
  const { w, h } = useBoxSize(surface);
  const hits = useMemo(() => {
    const raw = suggestions?.hits ?? [];
    const kept = new Set(replacementStarts(sound, hitStarts(raw, raw.length)));
    return raw.filter(hit => hit.frame > 0 && kept.has(hit.frame));
  }, [suggestions, sound]);
  const total = hits.length;
  const amount = useBlockDrag<{ pointer: number; count: number }>(JSON.stringify([sourceIdentity(sound.stamp), w, total > 1]));
  const current = slices.length - 1;
  const matched = current && current <= total && hitStarts(hits, current).every((at, i) => slices[i].start === at);
  const sent = cuts.waiting.filter(item => item.gesture.type === "hits").at(-1)?.gesture;
  const previewCount = amount.draft?.count ?? (sent?.type === "hits" ? sent.starts.length - 1 : undefined);
  const count = Math.min(total, previewCount ?? (matched ? current : total));
  const proposed = useMemo(() => replacementStarts(sound, hitStarts(hits, count)), [sound, hits, count]);
  const proposal = previewCount !== undefined ? proposed : null;
  const marks = proposal ? predictRecut(sound, proposal).slice(1) : hits.map(({ frame }) => ({ start: frame, trigger: null }));
  const limited = suggestions?.omitted && (suggestions.hits.length > total || hits.some(hit =>
    !audibleStart(sound, hit.frame) && !slices.some(s => s.start === hit.frame)));
  const grids = useMemo(() => ([4, 8, 16] as const).map(n => {
    const { count, hint } = gridPlan(sound, n);
    return { action: String(n), label: `1/${n} · ${count} ${count === 1 ? "slice" : "slices"}`, icon: "grid-2x2" as const,
      disabled: cuts.busy || !!hint, hint };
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
  const following = cuts.waiting.filter(item => item.gesture.type === "key").at(-1)?.selected;
  const flags = useFlags(cuts.picture, view, w, cuts.busy || !!amount.draft, cuts.act, following);
  const at = flags.follow && flags.picture.slices.find(s => s.id === flags.follow)?.trigger;
  if (typeof at === "number" && (at < view.start || at >= view.end - span * 18 / Math.max(36, w))) {
    const next = moveView(view, frames, (at - view.start) / span - 0.5);
    if (next.start !== view.start) setView(next);
  }
  const shape = useShape(flags.picture, selected, cuts, w, h, !!flags.held || !!amount.draft);
  const [sliderFocused, setSliderFocused] = useState(false);
  const [preview, showTighten] = useState(false);
  const timing = useMemo(() => (preview || cuts.tightened) && cuts.picture.slices.length > 1 ? tighten(cuts.picture) : null,
    [cuts.picture, preview, cuts.tightened]);
  const modes = ["slices", "one", "whole"] as const;
  const notice = suggestions === null ? "Couldn't find hits. Cut by hand or use Grid."
    : suggestions?.omitted ? limited ? "Some hits aren't marked." : "Only the 63 strongest hits are marked." : null;
  const picture = shape.picture;
  const shown = picture.slices.find(s => s.id === shape.id) ?? picture.slices[index];
  const announced = cuts.picture.slices.find(s => s.id === shown.id)!;
  const timingResult = !timing ? null : !cuts.tightened
    ? `${timing.changed.length} will move · ${timing.skipped.length} cannot move`
    : !timing.skipped.length ? null : timing.skipped.length === 1 ? "1 hit stayed where it was" : `${timing.skipped.length} hits stayed where they were`;
  const adjusting = shape.field === "cents" ? pitch(shown.cents) : shape.field === "gain"
    ? shown.gain ? (20 * Math.log10(shown.gain)).toFixed(1) + " dB" : "Silent"
    : shape.field === "fadeOut" ? Number((shown.fadeOut * 1000 / rate).toFixed(2)) + " ms" : null;
  const zoom = frames / span;
  const { size, center } = useMemo(() => pitchLayout(h), [h]);
  const ticks = useMemo(() => ruler(view, w, rate * 60 / sound.bpm * 4 / unit, beats), [view, w, rate, sound.bpm, unit, beats]);
  const from = Math.round(controls.region.start * frames), to = Math.round(controls.region.end * frames);
  const blocks = useMemo(() => visibleBlocks({ ...picture, trim: { start: from, end: to } }, view, w).map(b =>
    ({ ...b, top: center(b.slice.cents) - size / 2, height: size })), [picture, view, w, center, size, from, to]);
  const loaded = useDetail(command, channel, sound, view, w * scale, peaks);
  const moving = picture !== sound || from !== sound.trim.start || to !== sound.trim.end;
  const position = (source: number) => (timeFrame(picture, source * frames, "trim") - view.start) / span;
  const source = (x: number) => sourceFrame(sound, view.start + x * span, "trim") / frames;
  const reveal = (value: number) => {
    const x = position(value);
    if (x < 0 || x > 1) setView(moveView(view, frames, x - 0.5));
  };
  const a = position(controls.region.start) * w, b = position(controls.region.end) * w;
  const start = Math.min(a, b), end = Math.max(a, b);
  useLayoutEffect(() => {
    const detail = moving ? [{ start: 0, end: frames, data: peaks }] : loaded;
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
      if (flags.held || shape.held || el.querySelector(".wmark.dragging")) return;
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
  }, [frames, flags.held, shape.held]);

  const choose = useCallback((slice: SliceBlock) => {
    setId(slice.id);
    const end = slices[slices.findIndex(s => s.id === slice.id) + 1]?.trigger ?? frames;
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
      {preview && timing?.changed.map(t => <i className="tight-target" key={t} style={{ left: (t - view.start) * w / span }} />)}
      {picture.slices.slice(1).map((slice, i) => {
        const x = (slice.trigger - view.start) / span;
        if ((x < 0 || x >= 1) && flags.held !== slice.id) return null;
        const next = picture.slices[i + 2]?.trigger ?? frames;
        const width = Math.min(18, (next - slice.trigger) * w / span);
        return <TimingFlag key={slice.id} returnFocus={returnFocus} left={x * w} width={width} slice={slice} rate={rate} busy={cuts.busy}
          dim={!!proposal && !proposal.includes(slice.start)} conflict={!!timing?.skipped.includes(slice.id)} handlers={flags.handlers} />;
      })}
    </div>
  ), [ticks, w, picture.slices, view.start, span, frames, flags.held, flags.handlers, rate, cuts.busy, proposal, preview, timing, returnFocus]);
  const sliceHits = useMemo(() => blocks.map(({ slice, left, right, top, height }) =>
    <SliceHit key={slice.id} slice={slice} left={left} top={top} width={right - left} height={height} down={shape.down}
      cut={slices.length > 1} selected={selected.id === slice.id} reverse={reverse} pick={pick} />),
    [blocks, selected.id, reverse, pick, shape.down, slices.length]);
  return <section className="slice-blocks" aria-label="Blocks" onKeyUp={shape.keyUp}
    onFocus={e => setSliderFocused(e.target.matches('.shape-strip [role="slider"]'))}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSliderFocused(false); shape.blur(); }}
    onKeyDown={e => { if ((e.target as Element).closest(".block-surface, .block-keys")) shape.key(e); }}>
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
          {suggestions === undefined ? "Finding hits…" : suggestions === null ? "Scan failed" : total ? "Hits " + (proposed.length - 1) : "No hits"}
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
      {(adjusting || timingResult || notice) && <span className="block-notice" aria-hidden="true">
        {adjusting ? (shape.all ? "All" : "Slice " + sliceNumber(shown)) + " · " + adjusting : timingResult ?? notice}
      </span>}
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
        onKeyDown={key} {...shape.pointer}>
        <canvas ref={canvas} role="img" aria-label={name + " waveform"} />
        <PreviewLine cursor={cursor} sound={picture} view={view} />
        <WaveMarkers host={surface} w={w} zoom={{ position, source, reveal, span: span / frames }} {...controls}
          busy={cuts.busy || !!flags.held || !!amount.draft || shape.held} />
        {marks.map(({ start: frame, trigger }) => {
          const time = trigger ?? timeFrame(picture, frame);
          const x = (time - view.start) / span;
          if (x < 0 || x >= 1 || (!proposal && !audibleStart(picture, frame)) || slices.some(s => s.start === frame)) return null;
          return <button key={frame} ref={returnFocus} type="button" className="block-suggestion" style={{ left: x * w }}
            aria-label={"Cut at " + seconds(time, rate)} aria-disabled={cuts.busy || !!proposal} disabled={!!proposal}
            data-hint="Cut at this hit. The other dashed marks stay suggestions."
            onClick={e => { e.currentTarget.focus(); cuts.act({ type: "cut", frame }); }} />;
        })}
        {sliceHits}
      </div>
      <Slider className="block-scroll" min={0} max={frames - span} value={view.start}
        aria-label="Scroll waveform" disabled={zoom === 1} aria-valuetext={seconds(view.start, rate)}
        onChange={e => setView(moveView(view, frames, (e.target.valueAsNumber - view.start) / span))} />
    </div>
    <span className="visually-hidden" role="status">{notice}</span>
    <span className="visually-hidden" role="status" aria-live={shape.held || sliderFocused ? "off" : "polite"}
      aria-label={timingResult && !shape.held ? "Tighten result" : undefined}>
      {!shape.held && timingResult || [describe(announced, reverse), Math.round(announced.gain * 100) + "% level",
        Number((announced.fadeOut * 1000 / rate).toFixed(2)) + " ms fade"].join(", ")}
    </span>
    {slices.length > 1 ? <ShapeStrip shape={shape} index={index} act={cuts.act} compact={w <= 593} preview={showTighten} /> :
    <div className="block-detail">
      <b>Slice {sliceNumber(selected)}</b><strong>{noteName(selected.key)}</strong>
      <span>{seconds(selected.start, rate)} – {seconds(slices[index + 1]?.start ?? frames, rate)}</span>
      <span>{pitch(selected.cents)}</span>{selected.reverse !== reverse && <span>Reversed</span>}{selected.muted && <span>Muted</span>}
    </div>}
    <div className="block-player">
      {slices.length > 1 && <div className="block-mode">
        <span>Keys play</span>
        <Segmented name="Keys play" options={["Slices", "One", "Whole"]} min={0} value={modes.indexOf(sound.playback.mode)}
          disabled={cuts.busy} does="Play mapped slices, the selected slice on every key, or the whole sound."
          onChange={i => cuts.act({ type: "playback", mode: modes[i] }, selected.id)} />
        {sound.playback.mode === "one" && selected.id !== sound.playback.id &&
          <button type="button" className="dbutton" onClick={() => cuts.act({ type: "playback", mode: "one" }, selected.id)}>
            Use {sliceNumber(selected)}
          </button>}
      </div>}
      <KeyStrip slices={slices} selected={selected} pick={choose} navigate={key} reverse={reverse}
        assigned={sound.playback.mode === "one" ? sound.playback.id : undefined} />
    </div>
    {cuts.question}
  </section>;
}
