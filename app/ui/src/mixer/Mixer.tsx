import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { RoutePreview } from "./RoutePreview";
import { useSendRouting } from "./useSendRouting";
import { Inspector } from "./Inspector";
import { meterWindowNodes } from "./mixerMeterDriver";
import { createMixerStripMeters } from "./mixerStripMeters";
import { faderTravel, MixerGestures, navTarget, renderIndices, revealScroll, unsupportedReason, visibleWindow, type MixerProps, type MixerTrack, type ParamTarget, type Window } from "./mixerModel";
import { TrackStrip, type StripActions } from "./TrackStrip";
import "./mixer.css";

/** Strip width in CSS px, shared with the windowed row. */
const PITCH = 80;
/** Strips drawn beyond each edge of the view. */
const OVERSCAN = 2;
type MountedWindow = Window & { visible: Window };

/** The mixer: windowed vertical strips, the pinned master and the selected track's inspector. A
 * controlled component: the host's props are the truth, and every change is a command. */
export function Mixer(props: MixerProps & { delayMenu?: ReactNode; insertEditor?: ReactNode; availableHeight?: number; revealSelected?: Ref<() => void> }) {
  const { tracks, master, effects, selectedId, error, meters, unsupported } = props;
  const travel = faderTravel(props.availableHeight);
  const latest = useRef(props);
  const byId = useMemo(() => {
    const m = new Map<string, MixerTrack>(tracks.map((t) => [t.id, t]));
    m.set(master.id, master);
    return m;
  }, [tracks, master]);
  const latestNodes = useRef(byId);
  const [, repaint] = useReducer((n: number) => n + 1, 0);

  const [gestures] = useState(() => new MixerGestures());

  // Host updates first reach the gestures: one on a removed target ends before anything else runs.
  useLayoutEffect(() => {
    latest.current = props;
    latestNodes.current = byId;
    gestures.connect({
      emit: (c) => props.onCommand({ type: "param", ...c }),
      stored: (t: ParamTarget) => {
        const node = byId.get(t.nodeId);
        if (!node) return undefined;
        if (t.kind === "send") return node.sends.find((s) => s.id === t.sendId)?.amount;
        return t.kind === "level" ? node.level : node.pan;
      },
      locked: (t) => t.kind === "send" && !!byId.get(t.nodeId)?.pending,
      changed: repaint,
    });
    gestures.retain();
  });
  useEffect(() => {
    gestures.resume();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && gestures.cancelAll()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const blur = () => { gestures.cancelAll(); };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("blur", blur);
      gestures.dispose();
    };
  }, [gestures]);

  // ---------------- windowing ----------------
  const scroller = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState<MountedWindow>(() => {
    const initial = { start: 0, end: Math.min(tracks.length, 12) };
    return { ...initial, visible: initial };
  });
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const range = { count: latest.current.tracks.length, scroll: el.scrollLeft, viewport: el.clientWidth, pitch: PITCH };
    const next = visibleWindow({ ...range, overscan: OVERSCAN });
    const visible = visibleWindow({ ...range, overscan: 0 });
    setWin((w) => w.start === next.start && w.end === next.end
      && w.visible.start === visible.start && w.visible.end === visible.end ? w : { ...next, visible });
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  useLayoutEffect(measure, [measure, tracks.length]);

  // A routed instrument can open the mixer on a strip outside the first visible page.
  const revealSelected = useCallback(() => {
    const el = scroller.current;
    const selected = latest.current.selectedId;
    if (!el || !selected) return;
    const index = latest.current.tracks.findIndex((track) => track.id === selected);
    if (index >= 0) {
      el.scrollLeft = revealScroll(index, el.scrollLeft, el.clientWidth, PITCH);
      measure();
    }
  }, [measure]);
  useLayoutEffect(revealSelected, [revealSelected, selectedId]);
  useImperativeHandle(props.revealSelected, () => revealSelected, [revealSelected]);

  // ---------------- focus and keyboard ----------------
  const [focusId, setFocusId] = useState<string | null>(null);
  const focusNext = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const insertOpener = useRef<HTMLButtonElement | null>(null);
  const hasInsertEditor = props.insertEditor != null;
  const { routing, preview, notice } = useSendRouting(props, byId, scroller, root);
  const indexOf = useMemo(() => new Map(tracks.map((t, i) => [t.id, i])), [tracks]);

  useLayoutEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    const strip = [...(root.current?.querySelectorAll<HTMLElement>(".mx-strip[data-node]") ?? [])].find((el) => el.dataset.node === id);
    strip?.querySelector<HTMLElement>(".mx-pick")?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    if (hasInsertEditor || !insertOpener.current) return;
    const opener = insertOpener.current;
    insertOpener.current = null;
    if (document.activeElement !== document.body) return;
    if (opener.isConnected) {
      opener.focus();
      return;
    }
    const selectedStrip = [...(root.current?.querySelectorAll<HTMLElement>(".mx-strip[data-node]") ?? [])]
      .find((strip) => strip.dataset.node === selectedId);
    const fallback = selectedStrip?.querySelector<HTMLElement>(".mx-pick")
      ?? root.current?.querySelector<HTMLElement>(".mx-inspector");
    fallback?.focus();
  }, [hasInsertEditor, selectedId]);

  // ---------------- meters ----------------
  const [stripMeters] = useState(createMixerStripMeters);
  useLayoutEffect(() => stripMeters.connect(meters), [stripMeters, meters]);

  const [actions] = useState<StripActions>(() => ({
    command: (c) => {
      const track = latestNodes.current.get(c.type === "param" ? c.target.nodeId : c.nodeId);
      const viewing = c.type === "select" || c.type === "openInsert";
      if (!track || (track.pending && !viewing) || unsupportedReason(latest.current.unsupported, c.type) !== undefined) return;
      void latest.current.onCommand(c);
    },
    gestures,
    routing,
    focused: (id) => setFocusId(id),
    meter: (id, el) => stripMeters.setStrip(id, el && ((left, right, clips) => {
      const bars = el.children;
      for (let c = 0; c < 2; c++) {
        const bar = bars[c] as HTMLElement | undefined;
        if (!bar) continue;
        bar.style.transform = `scaleY(${c === 0 ? left : right})`;
        bar.classList.toggle("clip", (clips & (1 << c)) !== 0);
      }
    })),
    navigate: (fromId, key) => {
      const { tracks: list, master: m } = latest.current;
      const order = [...list.map((t) => t.id), m.id];
      const to = navTarget(order, fromId, key);
      if (to === null) return false;
      focusNext.current = to;
      setFocusId(to);
      const i = list.findIndex((t) => t.id === to);
      const el = scroller.current;
      if (el && i >= 0) el.scrollLeft = revealScroll(i, el.scrollLeft, el.clientWidth, PITCH);
      // The strip may be outside the drawn window until the scroll settles: draw it now.
      repaint();
      return true;
    },
  }));

  const routeSource = preview?.sourceId ?? null;
  const pinned = useMemo(() => [focusId, selectedId, routeSource].map((id) => id === null ? -1 : (indexOf.get(id) ?? -1)),
    [focusId, selectedId, routeSource, indexOf]);
  const drawn = useMemo(() => renderIndices(win, pinned, tracks.length), [win, pinned, tracks.length]);
  useLayoutEffect(() => {
    meters?.setVisible?.(meterWindowNodes(tracks, win.visible, pinned, drawn));
  }, [meters, tracks, win, pinned, drawn]);
  const selected = selectedId === null ? null : (byId.get(selectedId) ?? null);
  const tabId = focusId !== null && byId.has(focusId) ? focusId : selected ? selected.id : (tracks[0]?.id ?? master.id);
  return (
    <div className="mx" ref={root} style={{ "--mx-pitch": `${PITCH}px` } as CSSProperties}>
      <div className="mx-console">
        <div className="mx-scroll" ref={scroller} onScroll={measure} role="group" aria-label={`Mixer tracks (${tracks.length})`}>
          {tracks.length === 0 ? (
            <p className="mx-empty">There’s only the Master so far. Add a track, then choose which sounds go through it.</p>
          ) : (
            <div className="mx-row" style={{ width: tracks.length * PITCH }}>
              {drawn.map((i) => {
                const t = tracks[i];
                return (
                  <TrackStrip
                    key={t.id}
                    track={t}
                    travel={travel}
                    actions={actions}
                    nodes={byId}
                    meters={meters}
                    unsupported={unsupported}
                    index={i + 1}
                    level={gestures.shown({ kind: "level", nodeId: t.id }) ?? t.level}
                    pan={gestures.shown({ kind: "pan", nodeId: t.id }) ?? t.pan}
                    selected={t.id === selectedId}
                    tabStop={t.id === tabId}
                    left={i * PITCH}
                    routeTarget={preview?.targetId === t.id ? preview.kind : undefined}
                  />
                );
              })}
            </div>
          )}
        </div>
        <TrackStrip
          track={master}
          travel={travel}
          actions={actions}
          delayMenu={props.delayMenu}
          masterOutput={master.outputLabel}
          routeTarget={preview?.targetId === master.id ? preview.kind : undefined}
          nodes={byId}
          meters={meters}
          unsupported={unsupported}
          level={gestures.shown({ kind: "level", nodeId: master.id }) ?? master.level}
          pan={gestures.shown({ kind: "pan", nodeId: master.id }) ?? master.pan}
          selected={master.id === selectedId}
          tabStop={master.id === tabId}
        />
      </div>
      <Inspector
        key={selected?.id ?? ""}
        track={selected}
        master={selected?.id === master.id}
        masterOutput={master.outputLabel}
        removed={selectedId !== null && !selected}
        effects={effects}
        error={error ?? null}
        actions={actions}
        nodes={byId}
        unsupported={unsupported}
        insertEditor={props.insertEditor}
        rememberInsertOpener={(button) => { insertOpener.current = button; }}
      />
      {preview && <RoutePreview preview={preview} />}
      <div className="mx-route-status" role="status" aria-live="polite" aria-atomic="true">
        <span key={notice.sequence}>{notice.message}</span>
      </div>
    </div>
  );
}
