import { flushSync } from "react-dom";
import { bindingFor, useFindGroup, type Command } from "../find/bindings";
import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent } from "react";
import { Slider } from "../kit/Slider";
import { PlaylistVisible } from "../layout/playlistVisibility";
import { pickSound } from "../rack/audioFiles";
import { errorText } from "../api/project";
import { audioRevealKey, dropNotice } from "./audio/media";
import { createWaveformLoader, packWaveforms, visibleWaveforms } from "./audio/waveforms";
import { AudioEditGesture } from "./audio/editGesture";
import { AutomationOrder } from "./automation/AutomationOrder";
import { AutomationPointEditor } from "./automation/AutomationPointEditor";
import { selectedAutomationTrack } from "./automation/creation";
import { useAutomationCreation } from "./automation/creationContext";
import { AutomationEditGesture } from "./automation/editGesture";
import { useAutomationCurve } from "./automation/useAutomationCurve";
import { AudioClipInspector } from "./audio/AudioClipInspector";
import { useAudioDrop } from "./audio/useAudioDrop";
import { arrangementWaveform, type ClipSummary, type CurvePoint, type LoopRegion, type ArrangementStamp } from "../api/arrangement";
import type { PatternsView } from "../api/patterns";
import { activePatternDrag, endPatternDrag, onPatternDragEnd, PATTERN_DRAG_TYPE } from "../patterns/patternDrag";
import { ListPicker } from "../layout/ListPicker";
import { isProjectReplacing, onProjectReplacing, projectGeneration } from "../project/replacement";
import { registerGestureCancellation } from "../project/pending";
import { modalIsOpen } from "../project/shortcuts";
import { localPoint, tickAtX, type PlaylistView, type Point, type Rect } from "./geometry";
import { clipAtDrawCell, drawCellRect, drawPlacement, moveDrawCell, startDrawCell, type DrawCell } from "./drawCursor";
import { PatternGesture, type GestureGuard, type GestureInput } from "./gesture";
import { createPlaylistRenderer, readPlaylistPalette, type PlaylistRenderer, type PlaylistScene } from "./renderer";
import type { PlaylistModel } from "./usePlaylist";
import { extent, hitClip, projectClips, TRACK_HEIGHT, viewport, type RenderClip } from "./viewport";
import { ClipGroupGesture, crossedThreshold, marqueeRect, marqueeSelection, toggleSelection, togglesSelection, type ClipGroupInput, type GroupPreview } from "./groupGesture";
import { buildClipAction, selectedClips, selectionIsMuted, type ClipAction } from "./clipActions";
import { keyboardLoop, keyboardSeek, seekTarget, LoopGesture, rulerTick } from "./ruler";
import { visibleClipLabels } from "./visibleClipLabels";
import { patternDropPosition, patternPlacement, type PatternPlacement } from "./patternDrop";
import { seekReceiptSettled, type RulerLive, type SeekReceipt } from "./seekReceipt";
import "./playlist.css";

type SeekPreview = {
  tick: number;
  stamp: ArrangementStamp;
  live: RulerLive["current"];
  receipt: SeekReceipt | null;
};
type Props = Readonly<{ rulerLive: RulerLive; model: PlaylistModel; patterns: PatternsView | null; bpm: number; beats: number; unit: number; notifyAudioDrop: (message: string) => void }>;
type Active = { gesture: PatternGesture | AudioEditGesture | AutomationEditGesture | ClipGroupGesture; start: Point; moved: boolean; clickId: number | null; pointerId: number; stamp: ArrangementStamp; kind: GestureInput["kind"] };
type Tool = "draw" | "select" | "slice";
type DrawInput = "pointer" | "dismissed" | { cell: DrawCell; generation: number };
type ClipTiming = Omit<GestureInput, "kind" | "clip" | "sourceTicks">;
const SEEK_APPLICATION_TIMEOUT_MS = 1500;
const DEFAULT_VIEW: PlaylistView = { width: 1, height: 1, scrollTick: 0, scrollTrack: 0, tickWidth: 0.05, rowHeight: TRACK_HEIGHT };

export function Playlist({ model, patterns, bpm, beats, unit, rulerLive, notifyAudioDrop }: Props) {
  const visible = useContext(PlaylistVisible);
  const { state, mutate, reload, seek } = model;
  const snapshot = state.snapshot;
  // A guard-only change preserves all three arrays. Keep the projection and waveform inputs stable.
  const summaries = snapshot?.clips, tracks = snapshot?.tracks, assets = snapshot?.audioAssets, generation = snapshot?.generation;
  const page = useMemo(() => summaries && tracks && assets && generation !== undefined
    ? { clips: summaries, tracks, audioAssets: assets, generation } : null, [summaries, tracks, assets, generation]);
  const barTicks = Math.max(1, Math.floor(3840 / Math.max(1, unit))) * Math.max(1, beats);
  const quantum = Math.max(1, Math.round(barTicks / 4));
  const [pixelsPerBar, setPixelsPerBar] = useState(192);
  const [view, setView] = useState<PlaylistView>(DEFAULT_VIEW);
  const [tool, setTool] = useState<Tool>("draw");
  const [drawInput, setDrawInput] = useState<DrawInput>("dismissed");
  const pointerFocus = useRef(false);
  const tabFocus = useRef(false);
  const drawButtonHandoff = useRef(false);
  const [placementNotice, setPlacementNotice] = useState<(ArrangementStamp & {
    text: string; target?: DrawCell;
  }) | null>(null);
  const [selectedState, setSelected] = useState<{
    generation: number; ids: number[]; audioDrop?: { requestedTrack: number; revision: number };
  } | null>(null);
  // Keep the original inspector mounted until release. Closing it during capture can
  // clamp the panel scroll and move the canvas under a stationary pointer.
  const [heldInspector, setHeldInspector] = useState<{ generation: number; id: number | null } | null>(null);
  const liveIds = useMemo(() => new Set(summaries?.map(clip => clip.id)), [summaries]);
  // Only live IDs the user selected (or the copies a duplicate just made) are ever selected.
  // Never fall back to other clips: Delete acts on this selection.
  const selectedIds = useMemo(() => selectedState && selectedState.generation === snapshot?.generation
    ? selectedState.ids.filter(id => liveIds.has(id)) : [], [selectedState, snapshot?.generation, liveIds]);
  const selection = useMemo(() => new Set(selectedIds), [selectedIds]);
  const actionClips = useMemo(() => selectedClips(snapshot?.clips ?? [], selection), [snapshot, selection]);
  const automation = useAutomationCreation();
  const setAutomationSelection = automation?.setSelection;
  useLayoutEffect(() => {
    if (!setAutomationSelection || !snapshot) return;
    setAutomationSelection({
      stamp: snapshot,
      track: selectedAutomationTrack(actionClips, snapshot.tracks),
      selectCreated: (generation, clip) => setSelected({ generation, ids: [clip] }),
    });
    return () => setAutomationSelection(null);
  }, [actionClips, setAutomationSelection, snapshot]);
  const unmuteSelection = selectionIsMuted(actionClips);
  const clipLabel = selectedIds.length > 1 ? "clips" : "clip";
  const selected = selectedIds.length === 1 ? selectedIds[0] : null;
  const marquee = useRef<{ pointerId: number; start: Point; clientStart: Point; moved: boolean; stamp: ArrangementStamp; replacements: number } | null>(null);
  const [selectionRect, setSelectionRect] = useState<Rect | null>(null);
  const [groupPreview, setGroupPreview] = useState<GroupPreview | null>(null);
  const [capturedMembers, setCapturedMembers] = useState<ReadonlySet<number> | null>(null);
  const previewMembers = capturedMembers ?? selection;
  const [preview, setPreview] = useState<(RenderClip & { placing?: boolean }) | null>(null);
  const [loopPreview, setLoopPreview] = useState<LoopRegion | null>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const loopActive = useRef<{ gesture: LoopGesture; pointerId: number; stamp: ArrangementStamp } | null>(null);
  const seekRuler = useRef<HTMLDivElement>(null);
  const seekActive = useRef<(GestureGuard & { live: RulerLive["current"] }) | null>(null);
  const seekPreview = useRef<SeekPreview | null>(null);
  const seekPlayhead = useRef<HTMLDivElement>(null);
  const requestPlayhead = useRef<(() => void) | null>(null);
  const [previewIndex, setPreviewIndex] = useState(-1);
  const [sliceGuide, setSliceGuide] = useState<{ tick: number; trackIndex: number } | null>(null);
  const [rendererKind, setRendererKind] = useState<string>("Loading display");
  const dropPreview = useRef<RenderClip | null>(null);
  const patternDropPreview = useRef<RenderClip | null>(null);
  const [dropTrack, setDropTrack] = useState<number | null>(null);
  const [relinkError, setRelinkError] = useState<(ArrangementStamp & { asset: number; message: string }) | null>(null);
  const [displayError, setDisplayError] = useState<string | null>(null);
  const [displayAttempt, setDisplayAttempt] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null), scroll = useRef<HTMLDivElement>(null);
  const restoreCancelFocus = useRef(false);
  useEffect(() => {
    if (state.media !== null || !restoreCancelFocus.current) return;
    restoreCancelFocus.current = false;
    if (visible && document.activeElement === document.body && !isProjectReplacing() && !modalIsOpen()) canvas.current?.focus();
  }, [state.media, visible]);
  const renderer = useRef<PlaylistRenderer | null>(null), active = useRef<Active | null>(null);
  const draw = useRef<() => void>(() => {});
  const projection = useMemo<ReturnType<typeof projectClips> & { error: string | null }>(() => {
    if (!page) return { clips: [], lanes: [], error: null };
    try { return { ...projectClips(page, bpm), error: null }; }
    catch (error) { return { clips: [], lanes: [], error: String(error) }; }
  }, [page, bpm]);
  const { clips, lanes } = projection;
  const trackCount = snapshot?.tracks.length ?? 0;
  const trackName = (index: number) => snapshot?.tracks[index]?.name || `Track ${index + 1}`;
  const movedNotice = (from: number, to: number) => `No room on ${trackName(from)}. Placed on ${trackName(to)}.`;
  const storedCell = typeof drawInput === "object" && drawInput.generation === snapshot?.generation ? drawInput.cell : null;
  const drawCell = useMemo(() => tool === "draw" && storedCell
    ? moveDrawCell(storedCell, null, trackCount, quantum) : null, [tool, storedCell, trackCount, quantum]);
  const cursorClip = useMemo(() => drawCell && clipAtDrawCell(lanes[drawCell.trackIndex] ?? [], drawCell), [lanes, drawCell]);
  const clipSummaries = useMemo(() => new Map(summaries?.map(clip => [clip.id, clip])), [summaries]);
  const audioAssets = useMemo(() => new Map(snapshot?.audioAssets.map(asset => [asset.id, asset])), [snapshot]);
  const selectedClip = selected === null ? null : clipSummaries.get(selected);
  const inspectorId = heldInspector && heldInspector.generation === snapshot?.generation ? heldInspector.id : selected;
  const inspected = inspectorId === null ? null : clipSummaries.get(inspectorId);
  const inspectedAutomation = inspected?.content.type === "automation" ? { ...inspected, content: inspected.content } : null;
  const automationCurve = useAutomationCurve(snapshot, inspectedAutomation?.id ?? null, inspectedAutomation?.content.pointCount ?? null);
  const cursorTarget = cursorClip ? clipSummaries.get(cursorClip.id) : undefined;
  const cursorAutomation = cursorTarget?.content.type === "automation" && cursorTarget.id !== inspectorId ? cursorTarget : null;
  const cursorCurve = useAutomationCurve(snapshot, cursorAutomation?.id ?? null,
    cursorAutomation?.content.type === "automation" ? cursorAutomation.content.pointCount : null);
  // Selection may change while another pointer still holds the previous inspector.
  const pointsFor = (id: number, fromCursor = false) => id === inspectorId ? automationCurve.points
    : fromCursor && id === cursorAutomation?.id ? cursorCurve.points : undefined;
  const selectedPattern = selectedClip?.content.type === "pattern" ? selectedClip : null;
  const sourceId = selectedClip?.content.type === "automation" ? selectedClip.content.sourceId : undefined;
  const automationLinked = useMemo(() => sourceId !== undefined && snapshot?.clips.some(clip =>
    clip.id !== selected && clip.content.type === "automation" && clip.content.sourceId === sourceId), [snapshot, selected, sourceId]);
  const makeUniqueClip = selectedPattern ?? (automationLinked ? selectedClip : null);
  const missingAssets = useMemo(() => new Set(snapshot?.audioAssets.filter(asset => asset.missing).map(asset => asset.id)), [snapshot]);
  const inspectedAudio = inspected?.content.type === "audio" ? { ...inspected, content: inspected.content } : null;
  const selectedAsset = inspectedAudio ? audioAssets.get(inspectedAudio.content.asset) : null;
  const missingAsset = selectedAsset?.missing ? selectedAsset.id : null;
  const selectedIndex = useMemo(() => selected === null ? -1 : clips.findIndex(clip => clip.id === selected), [clips, selected]);
  const cancel = useCallback(() => {
    if (dropPreview.current) { dropPreview.current = null; setDropTrack(null); draw.current(); }
    const loop = loopActive.current; loopActive.current = null; loop?.gesture.cancel(); setLoopPreview(null);
    if (loop && ruler.current?.hasPointerCapture(loop.pointerId)) ruler.current.releasePointerCapture(loop.pointerId);
    const seeking = seekActive.current; seekActive.current = null;
    if (seekPreview.current) { seekPreview.current = null; requestPlayhead.current?.(); }
    if (seeking && seekRuler.current?.hasPointerCapture(seeking.pointerId)) seekRuler.current.releasePointerCapture(seeking.pointerId);
    const owned = active.current;
    const pointerId = owned?.pointerId ?? marquee.current?.pointerId;
    marquee.current = null; setSelectionRect(null); setGroupPreview(null); setCapturedMembers(null); setHeldInspector(null);
    active.current = null; owned?.gesture.cancel(); setPreview(null); setPreviewIndex(-1); setSliceGuide(null);
    const element = canvas.current;
    if (pointerId !== undefined && element?.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
  }, []);
  useEffect(() => registerGestureCancellation(cancel), [cancel]);
  useLayoutEffect(() => onProjectReplacing(() => setDrawInput("dismissed")), []);
  useEffect(() => {
    // A project prompt must own pointer input before its buttons can receive a click.
    const observer = new MutationObserver(() => { if (modalIsOpen()) cancel(); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    return () => observer.disconnect();
  }, [cancel]);
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      const captured = active.current ?? marquee.current ?? loopActive.current ?? seekPreview.current;
      if (!snapshot || isProjectReplacing() || (captured &&
        (captured.stamp.generation !== snapshot.generation || captured.stamp.revision !== snapshot.revision))) {
        cancel();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [snapshot, cancel, visible]);
  useEffect(() => {
    if (!visible) return;
    const end = () => { cancel(); setDrawInput(current => current === "pointer" ? current : "dismissed"); };
    window.addEventListener("blur", end);
    return () => { window.removeEventListener("blur", end); cancel(); };
  }, [cancel, visible]);
  useEffect(() => {
    if (!visible) return;
    const element = seekPlayhead.current;
    if (!element) return;
    let frame: number | undefined;
    let timeout: number | undefined;
    let previousX: number | undefined;
    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(drawPlayhead);
    };
    const drawPlayhead = () => {
      frame = undefined;
      window.clearTimeout(timeout);
      const preview = seekPreview.current;
      if (preview && preview.live !== rulerLive.current) cancel();
      const receipt = seekPreview.current?.receipt;
      if (receipt) {
        const now = performance.now();
        if (seekReceiptSettled(receipt, rulerLive.current.appliedSeekId, now)) seekPreview.current = null;
        else timeout = window.setTimeout(schedule, Math.ceil(receipt.deadline - now));
      }
      const tick = seekPreview.current?.tick ?? rulerLive.position.current;
      const x = tick === null ? -4 : (tick - view.scrollTick) * view.tickWidth;
      if (x !== previousX) {
        element.style.transform = `translateX(${x}px)`;
        previousX = x;
      }
    };
    const unsubscribe = rulerLive.subscribe(schedule);
    requestPlayhead.current = schedule;
    schedule();
    return () => {
      unsubscribe();
      requestPlayhead.current = null;
      window.clearTimeout(timeout);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [cancel, rulerLive, view.scrollTick, view.tickWidth, visible]);
  useEffect(() => {
    const element = canvas.current; if (!element) return;
    const display = createPlaylistRenderer(element); renderer.current = display;
    if (!display) { setDisplayError("The Playlist display is unavailable."); return; }
    setRendererKind(display.kind); setDisplayError(null);
    if (displayAttempt && document.activeElement === document.body) element.focus({ preventScroll: true });
    const lost = (event: Event) => { event.preventDefault(); cancel(); setDisplayError("The Playlist display was interrupted."); };
    element.addEventListener("webglcontextlost", lost);
    return () => { element.removeEventListener("webglcontextlost", lost); display.dispose(); renderer.current = null; };
  }, [cancel, displayAttempt]);
  useEffect(() => { if (visible) renderer.current?.setClips(clips); }, [clips, visible, displayAttempt]);
  useEffect(() => {
    if (visible) renderer.current?.setGroupSelection(capturedMembers ?? (selection.size > 1 ? selection : new Set()));
  }, [capturedMembers, selection, visible, displayAttempt]);
  useEffect(() => {
    if (!visible) return;
    const container = scroll.current; if (!container) return;
    const measure = () => {
      if (container.clientWidth > 0 && container.clientHeight > 0) setView(viewport(container.clientWidth, container.clientHeight, container.scrollLeft, container.scrollTop, pixelsPerBar, barTicks));
    };
    const observer = new ResizeObserver(measure); observer.observe(container);
    container.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); container.removeEventListener("scroll", measure); };
  }, [pixelsPerBar, barTicks, visible]);
  // Keep the canvas and its GPU resources when folded. Retire queued work and
  // silence direct redraw requests from media and gestures until it is visible.
  useEffect(() => {
    if (!visible || displayError) return;
    const render = () => {
      const element = canvas.current, display = renderer.current; if (!element || !display) return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const width = Math.round(view.width * dpr), height = Math.round(view.height * dpr);
      if (element.width !== width) element.width = width; if (element.height !== height) element.height = height;
      const scene: PlaylistScene = { view, dpr, barTicks, selected: selectedIndex, preview: preview ? { index: previewIndex, clip: preview } : null, group: groupPreview, drop: patternDropPreview.current ?? dropPreview.current };
      display.draw(scene, readPlaylistPalette(element));
    };
    draw.current = render;
    const frame = requestAnimationFrame(render);
    return () => { cancelAnimationFrame(frame); draw.current = () => {}; };
  }, [clips, selectedIndex, preview, previewIndex, view, barTicks, groupPreview, previewMembers, visible, displayError, displayAttempt]);
  useEffect(() => {
    if (!visible) return;
    const observer = new MutationObserver(() => draw.current()); observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
    const redraw = () => draw.current(); window.addEventListener("resize", redraw);
    return () => { observer.disconnect(); window.removeEventListener("resize", redraw); };
  }, [visible]);
  const waveforms = useRef<ReturnType<typeof createWaveformLoader> | null>(null);
  useEffect(() => {
    const loader = createWaveformLoader(arrangementWaveform, rows => {
      renderer.current?.setWaveforms(packWaveforms(rows));
      draw.current();
    });
    waveforms.current = loader;
    return () => { loader.update(-1, new Map(), [], []); waveforms.current = null; };
  }, [displayAttempt]);
  // The cached waveform belongs to the committed source and coordinates.
  const original = clips[previewIndex];
  const trimmedAudio = preview?.kind === "audio" && original &&
    (preview.startTick !== original.startTick || preview.lengthTicks !== original.lengthTicks) ? preview.id : null;
  const movingClips = groupPreview?.kind === "move" && (groupPreview.deltaTicks !== 0 || groupPreview.deltaTracks !== 0)
    ? capturedMembers : null;
  useEffect(() => {
    const visible = page ? visibleWaveforms(page, clips, view, missingAssets) : [];
    const targets = trimmedAudio === null && movingClips === null ? visible : visible.filter(({ clip }) =>
      clip.id !== null && clip.id !== trimmedAudio && !movingClips?.has(clip.id));
    waveforms.current?.update(snapshot?.generation ?? -1, state.waveformVersions, assets ?? [], targets);
  }, [page, assets, snapshot?.generation, state.waveformVersions, clips, view, missingAssets, trimmedAudio, movingClips, displayAttempt]);
  const dimensions = useMemo(() => extent(clips, trackCount, view, barTicks, drawCell?.tick), [clips, trackCount, view, barTicks, drawCell?.tick]);
  const busy = !visible || state.busy || state.media !== null || state.requiresRefresh || !snapshot || view.width <= 1 || view.height <= 1 || rendererKind === "Loading display" || Boolean(displayError || projection.error);
  const inspectorDisabled = busy || inspectorId !== selected;
  const placed = (stamp: ArrangementStamp, clip: number, requestedTrack: number) => {
    setSelected({ generation: stamp.generation, ids: [clip], audioDrop: { requestedTrack, revision: stamp.revision } });
  };
  useAudioDrop({
    canvas, snapshot, view, quantum, busy, bpm, lanes, placed,
    showPreview: clip => {
      const previous = dropPreview.current;
      if (previous === clip || (previous && clip && previous.startTick === clip.startTick &&
          previous.trackIndex === clip.trackIndex && previous.lengthTicks === clip.lengthTicks)) return;
      dropPreview.current = clip;
      if (previous?.trackIndex !== clip?.trackIndex) setDropTrack(clip?.trackIndex ?? null);
      draw.current();
    },
    report: notifyAudioDrop,
    commit: (stamp, input, skipped) => {
      setRelinkError(null);
      const replacements = projectGeneration();
      void model.importAudio(stamp, input).then(result => {
        if (replacements !== projectGeneration()) return;
        const id = result.status === "applied" ? result.reply.createdIds.at(-1) : undefined;
        if (id !== undefined && result.status === "applied") {
          placed(result.reply, id, input.track);
        }
        const notice = dropNotice(result.status, skipped);
        const files = skipped === 1 ? "1 more file was skipped" : `${skipped} more files were skipped`;
        if (notice === "retry") notifyAudioDrop("The playlist couldn’t accept audio. Try dropping it again.");
        else if (notice === "imported-and-skipped") notifyAudioDrop(`Imported ${input.name}. ${files}. Drop one audio file at a time.`);
        else if (notice === "skipped-only") notifyAudioDrop(`${files}. Drop one audio file at a time.`);
      });
    },
  });
  const pickingRelink = useRef(false);
  const relink = async () => {
    if (busy || !snapshot || missingAsset === null || pickingRelink.current || isProjectReplacing() || modalIsOpen()) return;
    const replacements = projectGeneration();
    const current = () => replacements === projectGeneration() && !isProjectReplacing();
    const report = (message: string) => {
      const latest = model.automationContext().state.snapshot;
      if (latest?.generation === snapshot.generation) {
        setRelinkError({ generation: latest.generation, revision: latest.revision, asset: missingAsset, message });
      }
    };
    pickingRelink.current = true;
    setRelinkError(null);
    try {
      const path = await pickSound("Find the missing audio file");
      if (!path) return;
      const result = current() && !modalIsOpen() ? await model.relinkAudio(snapshot, missingAsset, path) : null;
      if (replacements === projectGeneration() &&
          (!result || result.status === "blocked" || result.status === "stale" || result.status === "unsettled")) {
        report("The audio couldn’t be loaded. Choose Find file… to try again.");
      }
    } catch (error) {
      if (current()) report(errorText(error));
    } finally {
      pickingRelink.current = false;
    }
  };
  const coordinates = (event: { clientX: number; clientY: number }) => {
    const rect = canvas.current?.getBoundingClientRect(); if (!rect) throw new Error("Playlist input area is unavailable");
    const point = localPoint({ x: event.clientX, y: event.clientY }, rect, view);
    return { point, tick: tickAtX(point.x, view), row: Math.max(0, Math.floor(point.y / view.rowHeight + view.scrollTrack)) };
  };
  const showClipPreview = (gesture: PatternGesture | AudioEditGesture | AutomationEditGesture) => {
    if (gesture instanceof PatternGesture && gesture.blocked) {
      setPreview(null);
      return;
    }
    const clip = gesture.preview;
    const renderClip: RenderClip = "content" in clip
      ? { ...clip, kind: "pattern", lengthTicks: clip.content.lengthTicks, ink: snapshot?.tracks[clip.trackIndex]?.color ?? 0 }
      : clip;
    setPreview(active.current?.kind === "place" ? { ...renderClip, placing: true } : renderClip);
    setSliceGuide(gesture.sliceTick === null ? null : { tick: gesture.sliceTick, trackIndex: clip.trackIndex });
  };
  const begin = (gesture: Active["gesture"], input: GestureGuard & { kind: Active["kind"] }, index: number, start: Point, clickId: number | null) => {
    const element = canvas.current; if (!element) return;
    const moved = input.kind !== "move" && input.kind !== "copy" && input.kind !== "place";
    active.current = { gesture, start, clickId, moved, pointerId: input.pointerId, stamp: { ...input.stamp }, kind: input.kind };
    try { element.setPointerCapture(input.pointerId); } catch { cancel(); return; }
    setHeldInspector({ generation: input.stamp.generation, id: inspectorId });
    if (gesture instanceof ClipGroupGesture) setCapturedMembers(gesture.memberIds);
    else { showClipPreview(gesture); setPreviewIndex(index); }
  };
  const commit = async (stamp: ArrangementStamp, operations: Parameters<typeof mutate>[1], selectCreated = true, createdCount = 1, still?: () => boolean) => {
    const result = await mutate(stamp, operations, still);
    if (result.status === "applied" && selectCreated) {
      const id = result.reply.createdIds.at(-1);
      if (id !== undefined) setSelected({ generation: result.reply.generation, ids: result.reply.createdIds.slice(-createdCount) });
    }
    return result;
  };
  const commitPlacement = async (stamp: ArrangementStamp, gesture: PatternGesture,
    batch: Parameters<typeof mutate>[1] | null, keyboard = false) => {
    if (!batch) return;
    if (gesture.blocked) {
      setPlacementNotice({ generation: stamp.generation, revision: stamp.revision,
        text: "No room for this pattern on this track or below. The Playlist already has 256 tracks." });
      return;
    }
    const result = await commit(stamp, batch);
    if (result.status !== "applied") return;
    const id = result.reply.createdIds.at(-1);
    const { trackIndex, startTick } = gesture.preview;
    if (id === undefined || trackIndex === gesture.requestedTrack) return;
    const target = { tick: startTick, trackIndex };
    setPlacementNotice({ generation: result.reply.generation, revision: result.reply.revision, target,
      text: movedNotice(gesture.requestedTrack, trackIndex) });
    if (keyboard && document.activeElement === canvas.current) setDrawInput({ generation: stamp.generation, cell: target });
  };
  const selectedAction = async (action: ClipAction | "makeUnique", target?: ClipSummary) => {
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen()) return;
    const operations: Parameters<typeof mutate>[1] = action === "makeUnique"
      ? makeUniqueClip ? [{ kind: "makeUnique", clip: makeUniqueClip.id }] : []
      : buildClipAction(action, target ? [target] : actionClips, audioAssets, bpm);
    if (!operations.length) return;
    let still;
    if (action === "makeUnique" && makeUniqueClip?.content.type === "automation") {
      const guard = automation?.captureEditGuard(snapshot);
      if (!guard || guard === "devicePending") return;
      still = guard;
    }
    // A key action during a held preview owns that input: its later release sends nothing.
    cancel();
    const result = await mutate(snapshot, operations, still);
    if (result.status !== "applied") return;
    if (action === "duplicate" && result.reply.createdIds.length) {
      setSelected(current => current === selectedState ? {
        generation: result.reply.generation, ids: [...result.reply.createdIds],
      } : current);
    } else if (action === "delete" && selectedClip && (!target || target.id === selectedClip.id)) {
      // A single-clip delete closes its inspector (#449). A group delete keeps its IDs so
      // one Undo re-selects the restored group.
      setSelected(current => current === selectedState ? null : current);
    }
  };
  const focusFromPointer = () => {
    pointerFocus.current = true;
    try { canvas.current?.focus({ preventScroll: true }); }
    finally { pointerFocus.current = false; }
  };
  const editClip = (
    timing: ClipTiming, kind: Exclude<GestureInput["kind"], "place">, rendered: RenderClip,
    clip: ClipSummary, points: readonly CurvePoint[] | undefined,
  ) => {
    const { id, name, startTick, muted, content } = clip;
    if (content.type === "pattern") return new PatternGesture({
      ...timing, kind, sourceTicks: snapshot?.sourcePeriods[content.pattern],
      clip: { id, name, startTick, muted, trackIndex: rendered.trackIndex, content },
    });
    if (kind === "move" || kind === "copy") return null;
    const geometry = { ...timing, clip: { ...rendered, id } };
    if (content.type === "automation") {
      if (kind === "slice") return new AutomationEditGesture({ ...geometry, kind });
      if (!points) return null;
      const { type, target, priority, offsetTick, lengthTicks } = content;
      return new AutomationEditGesture({ ...geometry, kind, content: { type, target, priority, offsetTick, lengthTicks, points } });
    }
    const asset = audioAssets.get(content.asset);
    return asset ? new AudioEditGesture({
      ...geometry, kind, content, sourceRate: asset.sourceRate, sourceFrames: asset.sourceFrames, bpm,
    }) : null;
  };
  const drawSource = useMemo(() => patterns?.patterns.find(pattern => pattern.id === patterns.selected), [patterns]);
  const placementAt = (stamp: ArrangementStamp, tick: number, row: number) =>
    drawSource && patterns?.generation === stamp.generation
      ? patternPlacement(tick, row, lanes, quantum, barTicks, drawSource.steps) : null;
  const makePlacement = (stamp: NonNullable<typeof snapshot>, pointerId: number, tick: number,
    source: { id: number; name: string }, placement: PatternPlacement) => {
    const input: GestureInput = {
      kind: "place", pointerId, stamp, replacements: projectGeneration(), originTick: tick, originTrack: placement.requestedTrack,
      quantum, tracks: stamp.tracks, placement, clip: drawPlacement(source, placement),
    };
    return { input, gesture: new PatternGesture(input) };
  };
  const down = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || busy || !snapshot || isProjectReplacing() || modalIsOpen() ||
        (tool !== "select" && (event.ctrlKey || event.metaKey))) return;
    event.preventDefault();
    setDrawInput("pointer");
    cancel();
    focusFromPointer();
    const { point, tick, row } = coordinates(event);
    const preview = tool === "draw" ? placementAt(snapshot, tick, row) : null;
    const hit = hitClip(lanes[preview?.requestedTrack ?? row] ?? [], point.x, point.y, view,
      preview && { trackIndex: preview.requestedTrack, startTick: preview.startTick });
    if (hit) {
      const { id } = hit.clip;
      if (id === null) return;
      const clip = clipSummaries.get(id);
      if (tool === "select" && togglesSelection(event)) {
        if (clip) setSelected({ generation: snapshot.generation, ids: toggleSelection(selectedIds, id) });
        return;
      }
      const keepGroup = tool !== "draw" && selection.has(id);
      const ids = keepGroup ? selectedIds : [id];
      if (!keepGroup) setSelected({ generation: snapshot.generation, ids });
      if (hit.snappedOnly || !clip || (tool === "slice" && ids.length > 1)) return;
      const kind = tool === "slice" ? "slice" : event.altKey ? "copy" : ids.length === 1 && selected === id && hit.edge ? hit.edge === "start" ? "resizeStart" : "resizeEnd" : "move";
      const timing = { pointerId: event.pointerId, stamp: snapshot, replacements: projectGeneration(), originTick: tick, originTrack: row, quantum, tracks: snapshot.tracks };
      const start = { x: event.clientX, y: event.clientY };
      const index = kind === "copy" ? -1 : clips.indexOf(hit.clip);
      if ((kind === "move" || kind === "copy") && (ids.length > 1 || clip.content.type !== "pattern")) {
        // Native copies append in batch order, which also determines playlist paint order.
        const members = ids.length > 1 ? clips.filter(member => member.id !== null && selection.has(member.id)) : [hit.clip];
        const input: ClipGroupInput = { ...timing, kind };
        begin(new ClipGroupGesture(input, members), input, index, start, id);
      } else {
        const gesture = editClip(timing, kind, hit.clip, clip, pointsFor(id));
        if (gesture) begin(gesture, { ...timing, kind }, index, start, id);
      }
      return;
    }
    setSelected(null);
    if (tool === "select") {
      setHeldInspector({ generation: snapshot.generation, id: inspectorId });
      marquee.current = { pointerId: event.pointerId, start: point, clientStart: { x: event.clientX, y: event.clientY }, moved: false,
        stamp: { generation: snapshot.generation, revision: snapshot.revision }, replacements: projectGeneration() };
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { cancel(); }
      return;
    }
    if (!preview || !drawSource) return;
    const placement = makePlacement(snapshot, event.pointerId, tick, drawSource, preview);
    begin(placement.gesture, placement.input, -1, { x: event.clientX, y: event.clientY }, null);
  };
  const isDrag = (owned: Active, event: PointerEvent<HTMLCanvasElement>) => owned.moved || crossedThreshold(owned.start, {
    x: event.clientX, y: owned.kind === "place" ? owned.start.y : event.clientY,
  });
  const move = (event: PointerEvent<HTMLCanvasElement>, released = false) => {
    const box = marquee.current;
    if (box && box.pointerId === event.pointerId) {
      if (!snapshot || isProjectReplacing() || modalIsOpen() || !event.currentTarget.hasPointerCapture(event.pointerId) || box.replacements !== projectGeneration() || box.stamp.generation !== snapshot.generation || box.stamp.revision !== snapshot.revision) { cancel(); return; }
      box.moved ||= crossedThreshold(box.clientStart, { x: event.clientX, y: event.clientY });
      if (box.moved) {
        const rect = marqueeRect(box.start, coordinates(event).point);
        if (released) setSelected({ generation: snapshot.generation, ids: marqueeSelection(clips, rect, view) });
        else setSelectionRect(rect);
      }
      return;
    }
    const owned = active.current; if (!owned || owned.pointerId !== event.pointerId) return;
    if (isProjectReplacing() || modalIsOpen() || !event.currentTarget.hasPointerCapture(owned.pointerId)) { cancel(); return; }
    if (!isDrag(owned, event)) return;
    owned.moved = true;
    const { tick, row } = coordinates(event); owned.gesture.update(tick, row);
    if (owned.gesture instanceof ClipGroupGesture) setGroupPreview(owned.gesture.preview);
    else showClipPreview(owned.gesture);
  };
  const up = (event: PointerEvent<HTMLCanvasElement>) => {
    if (marquee.current?.pointerId === event.pointerId) { move(event, true); cancel(); return; }
    const owned = active.current; if (!owned || owned.pointerId !== event.pointerId || !snapshot) return;
    // Pending capture can be released before got/lostpointercapture is dispatched.
    if (isProjectReplacing() || modalIsOpen() || !event.currentTarget.hasPointerCapture(owned.pointerId)) { cancel(); return; }
    if (isDrag(owned, event)) {
      const { tick, row } = coordinates(event); owned.gesture.update(tick, row);
    } else if (owned.kind !== "place") {
      if (owned.clickId !== null) setSelected({ generation: snapshot.generation, ids: [owned.clickId] });
      cancel(); return;
    }
    const batch = owned.gesture.take({ pointerId: event.pointerId, stamp: snapshot, replacements: projectGeneration() });
    const stamp = owned.stamp; cancel();
    if (owned.kind === "place" && owned.gesture instanceof PatternGesture) {
      void commitPlacement(stamp, owned.gesture, batch);
      return;
    }
    // Slice keeps the original left fragment selected; copy selects its new ID.
    if (batch?.length) void commit(stamp, batch, owned.kind !== "slice", owned.gesture instanceof ClipGroupGesture ? batch.length : 1);
  };
  const clearPatternDrop = useCallback(() => {
    if (!patternDropPreview.current) return;
    patternDropPreview.current = null;
    setDropTrack(null);
    draw.current();
  }, []);
  useLayoutEffect(() => {
    const offEnd = onPatternDragEnd(clearPatternDrop);
    const offTransition = registerGestureCancellation(endPatternDrag);
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !activePatternDrag()) return;
      event.preventDefault();
      endPatternDrag();
    };
    const blur = () => endPatternDrag();
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", blur);
    return () => {
      offEnd();
      endPatternDrag();
      offTransition();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", blur);
    };
  }, [clearPatternDrop]);
  useLayoutEffect(() => {
    const drag = activePatternDrag();
    if (drag && (busy || drag.payload.generation !== snapshot?.generation ||
        drag.payload.generation !== patterns?.generation || !drag.element.isConnected ||
        !patterns.patterns.some(pattern => pattern.id === drag.payload.pattern))) endPatternDrag(drag);
  }, [busy, patterns, snapshot?.generation]);
  const patternSource = (generation: unknown, patternId: unknown) =>
    generation === snapshot?.generation && generation === patterns?.generation
      ? patterns?.patterns.find(pattern => pattern.id === patternId) : undefined;
  const patternPosition = (event: DragEvent<HTMLCanvasElement>, steps: number) =>
    patternDropPosition({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), view, lanes, quantum, barTicks, steps);
  const dragOver = (event: DragEvent<HTMLCanvasElement>) => {
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen() || !event.dataTransfer.types.includes(PATTERN_DRAG_TYPE)) {
      clearPatternDrop();
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const drag = activePatternDrag();
    const source = drag?.element.isConnected && drag.replacements === projectGeneration()
      ? patternSource(drag.payload.generation, drag.payload.pattern) : undefined;
    if (!source) { clearPatternDrop(); return; }
    const { startTick, trackIndex, lengthTicks } = patternPosition(event, source.steps);
    if (trackIndex === null) { clearPatternDrop(); return; }
    const ink = snapshot.tracks[trackIndex]?.color ?? 0;
    const previous = patternDropPreview.current;
    if (previous?.startTick === startTick && previous.trackIndex === trackIndex &&
        previous.lengthTicks === lengthTicks && previous.ink === ink) return;
    patternDropPreview.current = { id: null, kind: "pattern", name: source.name, startTick, trackIndex, lengthTicks, ink, muted: false };
    if (previous?.trackIndex !== trackIndex) setDropTrack(trackIndex);
    draw.current();
  };
  const drop = (event: DragEvent<HTMLCanvasElement>) => {
    const drag = activePatternDrag();
    endPatternDrag(drag);
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen()) return;
    const replacements = projectGeneration();
    if (drag && drag.replacements !== replacements) return;
    const raw = event.dataTransfer.getData(PATTERN_DRAG_TYPE); if (!raw || raw.length > 512) return;
    let payload: unknown; try { payload = JSON.parse(raw); } catch { return; }
    if (!payload || typeof payload !== "object" || !("generation" in payload) || !("pattern" in payload)) return;
    const source = patternSource(payload.generation, payload.pattern); if (!source) return;
    event.preventDefault();
    const position = patternPosition(event, source.steps);
    const { gesture } = makePlacement(snapshot, 0, position.startTick, source, position);
    void commitPlacement(snapshot, gesture, gesture.take({ pointerId: 0, stamp: snapshot, replacements }));
  };
  const chooseTool = (next: Tool, pointerActivation = false) => {
    cancel();
    const handoff = pointerActivation && drawButtonHandoff.current;
    drawButtonHandoff.current = false;
    if (tool === next) return;
    setTool(next);
    if (drawInput !== "pointer") setDrawInput("dismissed");
    // Pointer tool buttons return a pointer-selected clip to its existing keyboard owner.
    // Keyboard activation keeps normal toolbar focus and Tab order.
    if (next === "draw" && handoff && drawInput === "pointer" && selectedIds.length) focusFromPointer();
  };
  const blurGrid = () => setDrawInput(current => current === "pointer" ? current : "dismissed");
  const revealCell = (cell: DrawCell) => {
    const container = scroll.current;
    if (!container || !container.clientWidth || !container.clientHeight) return;
    // A wheel may already have moved the scroller before its scroll event updates React.
    const currentView = viewport(container.clientWidth, container.clientHeight, container.scrollLeft, container.scrollTop, pixelsPerBar, barTicks);
    const rect = drawCellRect(cell, currentView, quantum);
    const deltaX = rect.x < 0 ? rect.x : Math.max(0, rect.x + rect.width - currentView.width);
    const deltaY = rect.y < 0 ? rect.y : Math.max(0, rect.y + rect.height - currentView.height);
    if (deltaX) container.scrollLeft += deltaX;
    if (deltaY) container.scrollTop += deltaY;
  };
  // Decoding can finish after the destination changes. Reveal the published row.
  const placedAudio = useMemo(() => {
    const drop = selectedState?.audioDrop;
    if (!drop || !snapshot || drop.revision !== snapshot.revision || selectedIndex < 0) return null;
    const clip = clips[selectedIndex];
    const from = snapshot.tracks.findIndex(track => track.id === drop.requestedTrack);
    if (from < 0 || clip.kind !== "audio") return null;
    return { from, target: { tick: clip.startTick, trackIndex: clip.trackIndex } };
  }, [selectedState, snapshot, selectedIndex, clips]);
  const notice = placementNotice && placementNotice.generation === snapshot?.generation &&
    placementNotice.revision === snapshot.revision
    ? placementNotice : null;
  const placementText = placedAudio && placedAudio.from !== placedAudio.target.trackIndex
    ? movedNotice(placedAudio.from, placedAudio.target.trackIndex) : notice?.text;
  const revealKey = placedAudio && snapshot && selected !== null ? audioRevealKey(snapshot, selected) : notice?.target;
  const revealPlacement = useEffectEvent(() => {
    const target = placedAudio?.target ?? notice?.target;
    if (target) revealCell(target);
  });
  useLayoutEffect(() => {
    if (revealKey) revealPlacement();
  }, [revealKey]);
  const trackTab = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey) return;
    tabFocus.current = true;
    // Keep the flag through the browser's default focus move for this keypress.
    setTimeout(() => { tabFocus.current = false; }, 0);
  };
  const focusGrid = () => {
    const enteredByTab = tabFocus.current;
    tabFocus.current = false;
    if (pointerFocus.current || tool !== "draw" || !snapshot || busy || isProjectReplacing() || modalIsOpen()) return;
    // Focus restoration after a dialog or cancelled import keeps the selection as the edit target.
    if (!enteredByTab && (drawInput === "pointer" || selectedIds.length)) return;
    const cell = startDrawCell(view, trackCount, quantum);
    setDrawInput({ cell, generation: snapshot.generation });
    revealCell(cell);
  };
  const escapePlaylist = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    if (active.current || marquee.current || loopActive.current || seekActive.current || seekPreview.current || dropPreview.current) {
      event.preventDefault();
      cancel();
    } else if (event.currentTarget === canvas.current && drawCell) {
      event.preventDefault();
      setDrawInput("dismissed");
    }
  };
  const key = (event: KeyboardEvent<HTMLCanvasElement>) => {
    const pressed = event.key;
    if (pressed === "Escape") return escapePlaylist(event);
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    const remove = (pressed === "Delete" || pressed === "Backspace") && !event.shiftKey;
    const horizontal = pressed === "ArrowLeft" || pressed === "ArrowRight";
    const arrow = horizontal || pressed === "ArrowUp" || pressed === "ArrowDown" ? pressed : null;
    const navigate = !event.shiftKey ? arrow : null;
    const resize = horizontal && event.shiftKey;
    const place = pressed === "Enter" && !event.shiftKey;
    if (tool === "draw" && (navigate || resize || place || remove)) {
      event.preventDefault(); event.stopPropagation();
      if (busy || !snapshot || isProjectReplacing() || modalIsOpen()) return;
      if (navigate) {
        if (active.current || marquee.current) cancel();
        const cell = moveDrawCell(drawCell ?? startDrawCell(view, trackCount, quantum), navigate, trackCount, quantum);
        if (!drawCell || cell.tick !== drawCell.tick || cell.trackIndex !== drawCell.trackIndex) {
          setDrawInput({ cell, generation: snapshot.generation });
        }
        revealCell(cell);
        return;
      }
      if (event.repeat) return;
      if (!drawCell) {
        if (remove) void selectedAction("delete");
        return;
      }
      revealCell(drawCell);
      if (remove) {
        if (cursorTarget) void selectedAction("delete", cursorTarget);
        return;
      }
      if (place) {
        if (cursorTarget) {
          setSelected({ generation: snapshot.generation, ids: [cursorTarget.id] });
        } else {
          const position = placementAt(snapshot, drawCell.tick, drawCell.trackIndex);
          if (!position || !drawSource) return;
          const occupied = position.startTick !== drawCell.tick && clipAtDrawCell(lanes[drawCell.trackIndex] ?? [],
            { ...drawCell, tick: position.startTick });
          if (occupied) {
            setSelected({ generation: snapshot.generation, ids: [occupied.id] });
            return;
          }
          const { gesture } = makePlacement(snapshot, 0, drawCell.tick, drawSource, position);
          void commitPlacement(snapshot, gesture, gesture.take({ pointerId: 0, stamp: snapshot, replacements: projectGeneration() }), true);
        }
        return;
      }
      if (cursorTarget && cursorClip) {
        const timing = { pointerId: 0, stamp: snapshot, replacements: projectGeneration(), originTick: drawCell.tick,
          originTrack: drawCell.trackIndex, quantum, tracks: snapshot.tracks };
        const points = pointsFor(cursorTarget.id, true);
        const gesture = editClip(timing, "resizeEnd", cursorClip, cursorTarget, points);
        gesture?.update(drawCell.tick + (pressed === "ArrowLeft" ? -quantum : quantum), drawCell.trackIndex);
        const batch = gesture?.take({ ...timing, replacements: projectGeneration() });
        if (batch?.length) void commit(snapshot, batch, false);
      }
      return;
    }
    if (remove) {
      // Suppress WebKit history navigation even if a held key just admitted an edit.
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) void selectedAction("delete");
      return;
    }
    if (busy || !snapshot || !selectedIds.length || isProjectReplacing() || modalIsOpen() || event.repeat) return;
    if (horizontal) {
      event.preventDefault(); cancel();
      const members = clips.filter(member => member.id !== null && selection.has(member.id));
      if (!members.length) return;
      const gesture = new ClipGroupGesture({ kind: "move", pointerId: 0, stamp: snapshot, replacements: projectGeneration(), originTick: 0, originTrack: 0, quantum, tracks: snapshot.tracks }, members);
      gesture.update(pressed === "ArrowLeft" ? -quantum : quantum, 0);
      const batch = gesture.take({ pointerId: 0, stamp: snapshot, replacements: projectGeneration() });
      if (batch?.length) void commit(snapshot, batch, false);
    }
  };
  const tickAtRuler = (event: PointerEvent<HTMLDivElement>) =>
    rulerTick(event.clientX, event.currentTarget.getBoundingClientRect(), event.currentTarget.clientWidth, view);
  const loopDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || busy || !snapshot || isProjectReplacing() || modalIsOpen() || event.ctrlKey || event.metaKey) return;
    cancel(); event.currentTarget.focus();
    loopActive.current = { gesture: new LoopGesture({ pointerId: event.pointerId, stamp: snapshot, replacements: projectGeneration() }, tickAtRuler(event), quantum, event.clientX, snapshot.loopRegion?.enabled ?? true), pointerId: event.pointerId, stamp: snapshot };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { cancel(); }
  };
  const loopMove = (event: PointerEvent<HTMLDivElement>, release = false) => {
    const owned = loopActive.current;
    if (!owned || owned.pointerId !== event.pointerId) return;
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen() || !event.currentTarget.hasPointerCapture(event.pointerId)) { cancel(); return; }
    setLoopPreview(owned.gesture.update(tickAtRuler(event), event.clientX));
    if (!release) return;
    const batch = owned.gesture.take({ pointerId: event.pointerId, stamp: snapshot, replacements: projectGeneration() });
    cancel(); if (batch) void commit(owned.stamp, batch, false);
  };
  const seekDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || busy || !snapshot || isProjectReplacing() || modalIsOpen() || event.ctrlKey || event.metaKey) return;
    cancel();
    event.currentTarget.focus();
    const live = rulerLive.current;
    seekActive.current = { pointerId: event.pointerId, stamp: snapshot, replacements: projectGeneration(), live };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      cancel();
      return;
    }
    seekPreview.current = { tick: seekTarget(tickAtRuler(event), quantum), stamp: snapshot, live, receipt: null };
    requestPlayhead.current?.();
  };
  const seekMove = (event: PointerEvent<HTMLDivElement>, release = false) => {
    const owned = seekActive.current;
    if (!owned || owned.pointerId !== event.pointerId) return;
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen()
      || !event.currentTarget.hasPointerCapture(event.pointerId)
      || owned.live !== rulerLive.current || owned.replacements !== projectGeneration()
      || owned.stamp.generation !== snapshot.generation || owned.stamp.revision !== snapshot.revision) {
      cancel();
      return;
    }
    const position: SeekPreview = {
      tick: seekTarget(tickAtRuler(event), quantum), stamp: owned.stamp, live: owned.live, receipt: null,
    };
    if (!release) {
      seekPreview.current = position;
      requestPlayhead.current?.();
      return;
    }
    cancel();
    seekPreview.current = position;
    requestPlayhead.current?.();
    void seek(owned.stamp, position.tick).catch(() => undefined).then(id => {
      if (seekPreview.current !== position) return;
      if (id === undefined) seekPreview.current = null;
      else position.receipt = { id, deadline: performance.now() + SEEK_APPLICATION_TIMEOUT_MS };
      requestPlayhead.current?.();
    });
  };
  const seekCaptureLost = (event: PointerEvent<HTMLDivElement>) => {
    // Pointerup ends capture before the native seek settles.
    if (seekActive.current?.pointerId === event.pointerId) cancel();
  };
  const seekKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") return escapePlaylist(event);
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = keyboardSeek(event.key, rulerLive.position.current, quantum);
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy && snapshot && !isProjectReplacing() && !modalIsOpen() && !event.repeat) {
      cancel();
      void seek(snapshot, target);
    }
  };
  const loopKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") return escapePlaylist(event);
    if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!["Home", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (busy || !snapshot || isProjectReplacing() || modalIsOpen() || event.repeat) return;
    const previous = snapshot.loopRegion;
    const region = keyboardLoop(event.key, previous, view.scrollTick, quantum);
    if (!region || (previous?.startTick === region.startTick && previous.endTick === region.endTick)) return;
    cancel();
    void commit(snapshot, [{ kind: "setLoop", region }], false);
  };
  const shownLoop = loopPreview ?? snapshot?.loopRegion;
  const visibleLabels = useMemo(() => visibleClipLabels({ clips, preview, previewIndex, view, groupPreview, previewMembers }),
    [clips, preview, previewIndex, view, groupPreview, previewMembers]);
  const visibleIds = useMemo(() => new Set(visibleLabels.map(clip => clip.id)), [visibleLabels]);
  const clipOptions = useMemo(() => [
    { id: "", name: "None" },
    ...clips.filter(clip => clip.id !== null && (clip.id === selected || visibleIds.has(clip.id))).map(clip => ({
      id: String(clip.id),
      name: `${clip.name} · Track ${clip.trackIndex + 1} · ${clip.startTick} ticks`,
    })),
  ], [clips, selected, visibleIds]);
  // With a group selected, choosing None must still clear the selection.
  const pickerValue = selectedIds.length === 0 ? "" : selected?.toString() ?? null;
  const relinkMessage = relinkError && relinkError.generation === snapshot?.generation &&
    relinkError.revision === snapshot.revision && missingAssets.has(relinkError.asset) ? relinkError.message : null;
  const message = state.message ?? relinkMessage ?? projection.error;
  const needsReload = state.requiresRefresh || (!snapshot && !!state.message);
  const cursorRect = drawCell && drawCellRect(drawCell, view, quantum);
  const targetTrack = dropTrack ?? (preview?.placing ? preview.trackIndex : null);
  const targetRect = targetTrack === null ? null : drawCellRect({ trackIndex: targetTrack, tick: 0 }, view, quantum);
  const middle = targetRect ? targetRect.y + targetRect.height / 2 : null;
  const edge = middle === null ? null : middle < 0 ? "above" : middle >= view.height ? "below" : null;
  const cursorStatus = drawCell ? [
    drawCell.trackIndex < trackCount ? trackName(drawCell.trackIndex) : `New track ${drawCell.trackIndex + 1}`,
    `bar ${Math.floor(drawCell.tick / barTicks) + 1}, snap ${Math.floor((drawCell.tick % barTicks) / quantum) + 1}`,
    cursorClip ? `${cursorClip.name}, ${cursorClip.kind} clip` : "empty",
    cursorClip?.kind === "automation" && !pointsFor(cursorClip.id, true) ? "Automation points unavailable for resizing" : null,
  ].filter(Boolean).join(". ") : "";
  let status = `${snapshot?.total ?? 0} clips`;
  if (state.media === "import") status = "Importing audio…";
  else if (state.media === "relink") status = "Loading audio…";
  else if (state.busy) status = "Updating playlist…";
  else if (placementText) status = placementText;
  else if (state.cancelledMedia === "import") status = "Audio import cancelled";
  else if (state.cancelledMedia === "relink") status = "File loading cancelled";
  const toggleLoop = () => {
    if (!snapshot?.loopRegion || busy || isProjectReplacing() || modalIsOpen()) return;
    cancel(); void commit(snapshot, [{ kind: "setLoop", region: { ...snapshot.loopRegion, enabled: !snapshot.loopRegion.enabled } }], false);
  };
  useFindGroup("clips", () => {
    const rows: Command[] = [];
    const panel = bindingFor("playlist");
    const show = () => panel?.run();
    const waiting = needsReload ? "Reload the Playlist first." : busy ? "Wait for the Playlist to finish." : undefined;
    const editing = visible ? waiting : "Open the Playlist first.";
    const selected = selectedClip?.name ?? (selectedIds.length ? String(selectedIds.length) : "");
    const scope = selectedIds.length > 1 ? selected + " clips" : ("clip " + selected).trim();
    const pick = actionClips.length ? undefined : "Select a clip first.";
    const at = (selector: string) => document.querySelector<HTMLElement>(".playlist " + selector);
    function add(id: string, label: string, selector: string, run: () => void, disabled?: string, edit = false) {
      rows.push({ id: "clips/" + id, label, icon: "list-music", place: "Playlist", aliases: ["playlist"],
        target: edit ? [snapshot?.generation, snapshot?.revision, ...selectedIds].join(":") : undefined,
        disabled: (edit ? editing : visible && waiting) || disabled,
        anchor: () => visible ? at(selector) : panel?.anchor() ?? null, reveal: visible ? undefined : show,
        run: () => { if (!visible) flushSync(show); run(); } });
    }
    for (const [i, id] of (["draw", "select", "slice"] as const).entries()) {
      add(id, id[0].toUpperCase() + id.slice(1) + " tool for clips", `.playlist-tools [role=group] button:nth-child(${i + 1})`,
        () => { chooseTool(id); canvas.current?.focus({ preventScroll: true }); }, tool === id && visible ? "This tool is on now." : undefined);
    }
    add("zoom", "Playlist zoom", ".playlist-tools input", () => at(".playlist-tools input")?.focus());
    add("seek", "Seek", ".playlist-seek-ruler", () => seekRuler.current?.focus());
    add("region", "Loop region", ".playlist-loop-ruler", () => ruler.current?.focus());
    add("loop", `Turn ${snapshot?.loopRegion?.enabled ? "off" : "on"} the loop`, ".playlist-tools > button", toggleLoop,
      snapshot?.loopRegion ? undefined : "Set a loop on the ruler first.", true);
    add("duplicate", "Duplicate " + scope, ".playlist-tools > button:last-of-type", () => void selectedAction("duplicate"), pick, true);
    add("mute", (unmuteSelection ? "Unmute " : "Mute ") + scope, ".playlist-selection > button[aria-label*=selected]",
      () => void selectedAction("mute"), pick, true);
    add("unique", "Make unique" + (makeUniqueClip ? " · " + selected : ""), ".playlist-selection > button:not([aria-label])",
      () => void selectedAction("makeUnique"), makeUniqueClip ? undefined : "Select a pattern or linked automation clip first.", true);
    const reverse = ".playlist-audio-controls button";
    add("reverse", (inspectedAudio?.content.reverse ? "Restore audio" : "Reverse audio") + (inspectedAudio ? " · " + selected : ""),
      reverse, () => at(reverse)?.click(), !inspectedAudio || !selectedAsset ? "Select an audio clip first." :
        inspectorDisabled ? "Wait for the Playlist to finish." : undefined, true);
    add("relink", "Find file for missing audio", ".playlist-relink", () => void relink(),
      missingAsset === null ? "Select a missing audio clip first." : inspectorDisabled ? "Wait for the Playlist to finish." : undefined, true);
    add("settings", "Automation settings", ".automation-settings select", () => at(".automation-settings select")?.focus(),
      !inspectedAutomation ? "Select an automation clip first." : !automationCurve.points ? "Wait for automation to load." : undefined);
    return rows;
  });
  const order = snapshot && <AutomationOrder page={snapshot} selection={actionClips}
    disabled={busy || heldInspector !== null}
    onEdit={(operation, still) => { cancel(); void commit(snapshot, [operation], false, 1, still); }} />;
  return <section className="playlist" aria-label="Playlist" aria-busy={state.busy || state.media !== null} onKeyDownCapture={trackTab}>
    {displayError && <p role="alert" className="playlist-error">{displayError} <button type="button" onClick={() => {
      setRendererKind("Loading display");
      setDisplayError(null);
      setDisplayAttempt(attempt => attempt + 1);
    }}>Try again</button></p>}
    {needsReload && <p role="alert" className="playlist-error">
      {state.message ?? "The Playlist needs to reload."}{" "}
      <button type="button" disabled={state.busy || state.media !== null}
        onClick={() => { cancel(); void reload(); }}>Refresh playlist</button>
    </p>}
    <header className="playlist-tools"><h2>Playlist</h2>
      <div role="group" aria-label="Playlist tool">
        <button type="button" aria-pressed={tool === "draw"} onPointerDown={() => {
          drawButtonHandoff.current = document.activeElement === canvas.current;
        }} onClick={event => chooseTool("draw", event.detail > 0)}>Draw</button>
        <button type="button" aria-pressed={tool === "select"} onClick={() => chooseTool("select")}>Select</button>
        <button type="button" aria-pressed={tool === "slice"} onClick={() => chooseTool("slice")}>Slice</button>
      </div>
      <button type="button" aria-pressed={snapshot?.loopRegion?.enabled ?? false} disabled={busy || !snapshot?.loopRegion} onClick={toggleLoop}>Loop {snapshot?.loopRegion?.enabled ? "on" : "off"}</button>
      <span className="playlist-snap">Snap ¼ bar</span>
      <button type="button" disabled={busy || !actionClips.length} onClick={() => { void selectedAction("duplicate"); }}>Duplicate {clipLabel}</button>
      <label>Zoom
        <Slider aria-label="Playlist zoom" min={96} max={768} step={24} value={pixelsPerBar}
          onChange={event => { cancel(); setPixelsPerBar(event.currentTarget.valueAsNumber); }} />
      </label>
    </header>
    <div ref={seekRuler} className="playlist-ruler playlist-seek-ruler" role="group" aria-label="Playlist seek ruler" tabIndex={0} aria-disabled={busy}
      aria-description="Click or drag to seek. Home seeks to zero; arrow keys seek one snap from the live position."
      data-hint="Click or drag to set the playhead. Home seeks to zero; arrow keys move one snap."
      onPointerDown={seekDown} onPointerMove={event => seekMove(event)} onPointerUp={event => seekMove(event, true)}
      onPointerCancel={cancel} onLostPointerCapture={seekCaptureLost} onKeyDown={seekKey}>
      <span className="playlist-seek-label" aria-hidden="true">Seek</span>
      <div ref={seekPlayhead} className="playlist-seek-playhead" aria-hidden="true" />
    </div>
    <div ref={ruler} className="playlist-ruler playlist-loop-ruler" role="group" aria-label="Playlist loop ruler" tabIndex={0} aria-disabled={busy}
      aria-description="Drag to set a loop. Shift+Home sets a loop. Hold Shift and use up or down to adjust its start, or left or right to adjust its end."
      data-hint="Drag to set a loop. Shift+Home sets a loop. With Shift held, up/down adjusts the start and left/right adjusts the end."
      onPointerDown={loopDown} onPointerMove={event => loopMove(event)} onPointerUp={event => loopMove(event, true)} onPointerCancel={cancel} onLostPointerCapture={cancel}
      onKeyDown={loopKey}>
      {shownLoop && <div className="playlist-loop" data-enabled={shownLoop.enabled} style={{ left: (shownLoop.startTick - view.scrollTick) * view.tickWidth, width: (shownLoop.endTick - shownLoop.startTick) * view.tickWidth }} /> }{Array.from({ length: Math.min(128, Math.ceil(view.width / pixelsPerBar) + 2) }, (_, index) => {
      const bar = Math.floor(view.scrollTick / barTicks) + index; return <span key={bar} style={{ left: (bar * barTicks - view.scrollTick) * view.tickWidth }}>{bar + 1}</span>;
    })}</div>
    <div ref={scroll} className="playlist-scroll"><div className="playlist-space" style={{ width: dimensions.width, height: dimensions.height }}>
      <div className="playlist-camera" style={{ left: view.scrollTick * view.tickWidth, top: view.scrollTrack * view.rowHeight, width: view.width, height: view.height }}>
        <canvas key={displayAttempt} ref={canvas} tabIndex={0} role="application" aria-label="Playlist clips" aria-disabled={busy} aria-describedby="playlist-help" data-renderer={rendererKind}
          data-hint="Draw places the selected pattern. Drag moves a clip, Alt-drag copies it; select a clip to resize its edges. Slice cuts inside a clip on release. Escape cancels." onPointerDown={down} onPointerMove={event => move(event)} onPointerUp={up} onPointerCancel={cancel} onLostPointerCapture={cancel}
          onDragOver={dragOver} onDragLeave={clearPatternDrop} onDrop={drop} onKeyDown={key} onFocus={focusGrid} onBlur={blurGrid} />
        {!busy && snapshot?.total === 0 && dropTrack === null && !cursorRect && drawSource &&
          <p className="playlist-empty">{tool !== "draw" && "Choose Draw. "}
            Click a track to place <bdi>{drawSource.name}</bdi>, or drop an audio file on it.</p>}
        {edge && targetTrack !== null && <div className={`playlist-placement-edge ${edge}`}>
          <span aria-hidden="true">{edge === "above" ? "↑" : "↓"}</span> Place on {trackName(targetTrack)}
        </div>}
        <div className="playlist-labels" aria-hidden="true">{cursorRect && <div className="playlist-draw-cursor" style={{
          left: cursorRect.x, top: cursorRect.y, width: cursorRect.width, height: cursorRect.height,
        }} />}{selectionRect && <span className="playlist-marquee" style={{ position: "absolute", left: selectionRect.x, top: selectionRect.y, width: selectionRect.width, height: selectionRect.height, border: "1px solid var(--select)", background: "color-mix(in srgb, var(--select) 15%, transparent)" }} />}{snapshot?.tracks.map((track, index) => <span className="playlist-track-name" key={track.id} style={{ left: 4, top: (index - view.scrollTrack) * view.rowHeight + 1 }}>{track.name}</span>)}{visibleLabels.map((clip, index) => <span className={clip.kind === "automation" ? "automation-label" : undefined} key={clip.id ?? `preview-${index}`} style={{ left: Math.max(0, (clip.startTick - view.scrollTick) * view.tickWidth) + 6, top: (clip.trackIndex - view.scrollTrack) * view.rowHeight + 21,
          maxWidth: Math.max(0, Math.min(clip.lengthTicks * view.tickWidth - 12, view.width)) }}>{clip.name}{clip.kind !== "pattern" ? ` · ${clip.kind}` : ""}</span>)}{sliceGuide && <div className="playlist-slice-guide" style={{ left: (sliceGuide.tick - view.scrollTick) * view.tickWidth, top: (sliceGuide.trackIndex - view.scrollTrack) * view.rowHeight + 18, height: Math.min(42, Math.max(1, view.rowHeight - 22)) }} />}</div>
      </div>
    </div></div>
    <span className="visually-hidden" aria-live="polite" aria-atomic="true">{cursorStatus}</span>
    <div className="playlist-status">
      <span id="playlist-help" className={placementText ? "visually-hidden" : undefined}>{tool === "draw"
        ? "Arrows move the cursor. Enter places or selects. Shift + Left/Right resizes. Delete removes. Esc exits."
        : "Select: modifier-click toggles, drag empty space to box-select. Drag moves, Alt-drag copies. Esc cancels."}</span>
      <span aria-live="polite">{selectedIds.length} selected</span>
      <span role="status">{status}</span>
      {state.media && <button type="button" disabled={state.cancelRequested} aria-label={state.media === "import" ? "Cancel audio import" : "Cancel loading audio"} onClick={event => {
        restoreCancelFocus.current = event.detail === 0;
        void model.cancelMedia();
      }}>Cancel</button>}
    </div>
    <div className="playlist-selection">
      <span>Selected clip</span>
      <ListPicker
        label="Selected playlist clip"
        options={clipOptions}
        value={pickerValue}
        placeholder={selectedIds.length > 1 ? "Multiple clips" : "None"}
        disabled={state.busy || state.media !== null}
        onCommit={id => {
          cancel();
          setSelected(id ? { generation: snapshot?.generation ?? 0, ids: [Number(id)] } : null);
        }}
      />
      <button type="button" aria-label={`${unmuteSelection ? "Unmute" : "Mute"} selected ${clipLabel}`} disabled={busy || !actionClips.length} onClick={() => { void selectedAction("mute"); }}>{unmuteSelection ? "Unmute" : "Mute"}</button>
      <button type="button" disabled={busy || !makeUniqueClip} onClick={() => { void selectedAction("makeUnique"); }}>Make unique</button>
      {missingAsset !== null && <button type="button" className="playlist-relink" disabled={inspectorDisabled} onClick={() => { void relink(); }}>Find file…</button>}
      <button type="button" aria-label={`Delete selected ${clipLabel}`} disabled={busy || !actionClips.length} onClick={() => { void selectedAction("delete"); }}>Delete</button>
    </div>
    {selectedIds.length > 1 && !heldInspector && order}
    {snapshot && inspectedAudio && selectedAsset && <AudioClipInspector key={`${snapshot.generation}:${inspectedAudio.id}`}
      clip={inspectedAudio} asset={selectedAsset} stamp={snapshot} disabled={inspectorDisabled} bpm={bpm} beats={beats} unit={unit}
      canFollow={stamp => visible && inspectorId === selected && model.canFollowAudio(stamp, inspectedAudio.id)}
      onAdjust={(stamp, edit) => { cancel(); return model.adjustAudio(stamp, inspectedAudio.id, edit); }}
      onEdit={(stamp, operation) => { cancel(); void commit(stamp, [operation], false); }} />}
    {snapshot && inspectedAutomation &&
      <AutomationPointEditor key={`${snapshot.generation}:${inspectedAutomation.id}`}
        clip={inspectedAutomation} stamp={snapshot} curve={automationCurve} disabled={inspectorDisabled}
        onEdit={(stamp, operation, still) => { cancel(); void commit(stamp, [operation], false, 1, still); }}>{order}</AutomationPointEditor>}
    {message && !needsReload && <p role="alert" className="playlist-error">{message}</p>}
    {missingAsset !== null && <p className="playlist-readonly">This clip’s audio is missing. Find the file to hear it again.</p>}
  </section>;
}
