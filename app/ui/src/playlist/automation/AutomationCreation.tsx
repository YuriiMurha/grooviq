import { ErrorArea } from "../../kit/ErrorArea";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ContextMenu } from "../../kit/Menu";
import { PointPopover } from "../../kit/AnchoredPanel";
import type { ArrangementStamp } from "../../api/arrangement";
import type { ProjectView } from "../../api/project";
import { ListPicker } from "../../layout/ListPicker";
import { useProject } from "../../project/context";
import { registerGestureCancellation } from "../../project/pending";
import { isProjectReplacing, onProjectReplacing, projectGeneration } from "../../project/replacement";
import { modalIsOpen } from "../../project/shortcuts";
import type { Point } from "../geometry";
import type { PlaylistModel } from "../usePlaylist";
import { automationPlacement, automationStartOptions, buildAutomationCreation, currentControlValue, type ControlTarget, type StartChoice, type TrackChoice } from "./creation";
import { AutomationCreationContext, type PlaylistSelection } from "./creationContext";
import { pointTarget } from "./target";
import "./automation.css";

type Props = {
  onError: (message: string) => void;
  model: PlaylistModel;
  rulerPosition: { readonly current: number | null };
  children: ReactNode;
};

type Invocation = {
  sessionView: ProjectView;
  stamp: ArrangementStamp;
  replacements: number;
  target: ControlTarget;
  value: number;
  anchor: HTMLElement;
  at: Point;
  placing?: boolean;
  track: number | null;
  starts: readonly StartChoice[];
};

const startNames: Record<StartChoice, string> = { playhead: "Playhead", loop: "Loop start", song: "Song start" };
const sameStamp = (a: ArrangementStamp | null | undefined, b: ArrangementStamp) => a?.generation === b.generation && a.revision === b.revision;

export function AutomationCreation({ model, rulerPosition, children, onError }: Props) {
  const { view } = useProject();
  const [invocation, setInvocation] = useState<Invocation | null>(null);
  const selection = useRef<PlaylistSelection | null>(null);
  const gestureReaders = useRef(new Set<() => boolean>());
  const registerDeviceGesture = useCallback((hasActiveChanges: () => boolean) => {
    const readers = gestureReaders.current;
    readers.add(hasActiveChanges);
    return () => { readers.delete(hasActiveChanges); };
  }, []);
  const setSelection = useCallback((next: PlaylistSelection | null) => { selection.current = next; }, []);
  // A late close from the context menu must not dismiss its placement question.
  const dismiss = useCallback(() => setInvocation(current => current === invocation ? null : current), [invocation]);
  const snapshot = model.state.snapshot;
  const active = invocation && invocation.sessionView === view && invocation.replacements === projectGeneration() &&
    sameStamp(snapshot, invocation.stamp) && !model.state.busy && model.state.media === null && !model.state.requiresRefresh ? invocation : null;
  if (invocation && !active) setInvocation(null);

  const deviceGestureActive = () => Array.from(gestureReaders.current).some(hasActiveChanges => hasActiveChanges());
  const editableArrangement = () => {
    const { sessionView, state } = model.automationContext();
    if (!state.snapshot || state.busy || state.media !== null || state.requiresRefresh || isProjectReplacing() || modalIsOpen()) return null;
    return { sessionView, snapshot: state.snapshot };
  };
  const available = () => {
    const current = editableArrangement();
    if (!current?.sessionView || current.sessionView.generation !== current.snapshot.generation || deviceGestureActive()) return null;
    return { sessionView: current.sessionView, snapshot: current.snapshot };
  };
  const stillCurrent = (sessionView: ProjectView) => () =>
    model.automationContext().sessionView === sessionView && !modalIsOpen() && !deviceGestureActive();
  const captureEditGuard = (stamp: ArrangementStamp) => {
    const current = editableArrangement();
    if (!current || !sameStamp(current.snapshot, stamp)) return null;
    if (!current.sessionView || deviceGestureActive()) return "devicePending" as const;
    return current.sessionView.generation === stamp.generation ? stillCurrent(current.sessionView) : null;
  };

  const open = (target: ControlTarget, shown: number, anchor: HTMLElement, at: Point) => {
    const current = available();
    if (!current) return;
    const { sessionView, snapshot } = current;
    const value = currentControlValue(sessionView.channels, target, shown);
    if (value === null) return;
    const selected = selection.current;
    setInvocation({
      sessionView, stamp: { generation: snapshot.generation, revision: snapshot.revision }, replacements: projectGeneration(),
      target, value, anchor, at, track: selected && sameStamp(selected.stamp, snapshot) ? selected.track : null,
      starts: automationStartOptions(rulerPosition.current, snapshot.loopRegion),
    });
  };

  const submit = async (request: Invocation, track: TrackChoice, start: StartChoice) => {
    const current = available();
    if (!request.anchor.isConnected || !current || current.sessionView !== request.sessionView || !sameStamp(current.snapshot, request.stamp) ||
        request.replacements !== projectGeneration()) return;
    if (request.track !== null && (selection.current?.track !== track || !sameStamp(selection.current?.stamp, request.stamp))) return;
    const { sessionView, snapshot } = current;
    const spec = pointTarget(request.target);
    const tick = rulerPosition.current;
    const placement = request.starts.includes(start)
      ? automationPlacement(start, tick, snapshot.loopRegion, sessionView.timeSignature) : null;
    if (!spec || !placement) return;
    const batch = buildAutomationCreation(request.target, request.value, spec.name, placement, snapshot.tracks, track);
    if (!batch) return;
    const result = await model.mutate(request.stamp, batch, stillCurrent(sessionView));
    if (result.status === "applied" && projectGeneration() === request.replacements) {
      const clip = result.reply.createdIds.at(-1);
      if (clip !== undefined) selection.current?.selectCreated(result.reply.generation, clip);
    }
  };

  useEffect(() => {
    if (!active) return;
    const observer = new MutationObserver(() => {
      if (modalIsOpen() || !active.anchor.isConnected) dismiss();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-modal"] });
    const offTransition = registerGestureCancellation(dismiss);
    const offReplacement = onProjectReplacing(dismiss);
    return () => {
      observer.disconnect();
      offTransition();
      offReplacement();
    };
  }, [dismiss, active]);

  return <AutomationCreationContext.Provider value={{ open, setSelection, registerDeviceGesture, captureEditGuard }}>
    {children}
    {active && snapshot && <ErrorArea name="The automation menu" actions={<button className="btn" onClick={dismiss}>Close</button>}>{active.placing
      ? <Placement request={active} tracks={snapshot.tracks} dismiss={dismiss}
          submit={(track, start) => { void submit(active, track, start); }} />
      : <ContextMenu dismissOnWheel label="Parameter actions" button={active.anchor} point={active.at} onClose={dismiss} onError={onError}
          items={[{ action: "create", label: "Create automation clip", icon: "plus", pick: () => {
            if (active.track !== null && active.starts.length === 1 && active.starts[0] !== "song") {
              dismiss();
              void submit(active, active.track, active.starts[0]);
            } else setInvocation({ ...active, placing: true });
          } }]} />}</ErrorArea>}
  </AutomationCreationContext.Provider>;
}

function Placement({ request, tracks, dismiss, submit }: {
  request: Invocation;
  tracks: readonly { id: number; name: string }[];
  dismiss: () => void;
  submit: (track: TrackChoice, start: StartChoice) => void;
}) {
  const { starts } = request;
  const [track, setTrack] = useState<TrackChoice | null>(request.track);
  const [start, setStart] = useState<StartChoice | null>(starts[0] === "song" ? null : starts[0]);
  const close = () => {
    if (request.anchor.isConnected && !modalIsOpen() && !isProjectReplacing()) request.anchor.focus({ preventScroll: true });
    dismiss();
  };
  const ready = track !== null && start !== null && starts.includes(start);
  const accept = () => {
    if (!ready) return;
    close();
    submit(track, start);
  };
  return <PointPopover point={request.at} dismiss={dismiss} close={close} aria-label="Automation clip placement"
    className="menu row-menu automation-create">
    <ListPicker label="Automation track" value={track === null ? "" : String(track)} placeholder="Choose track"
      options={tracks.length ? tracks.map(item => ({ id: String(item.id), name: item.name })) : [{ id: "new", name: "Create Track 1" }]}
      disabled={request.track !== null}
      onCommit={id => setTrack(id === "new" ? id : Number(id))} />
    <ListPicker label="Automation start" value={start ?? ""} placeholder="Choose start"
      options={starts.map(id => ({ id, name: startNames[id] }))}
      onCommit={id => { if (id === "playhead" || id === "loop" || id === "song") setStart(id); }} />
    <div className="modal-actions">
      <button type="button" className="btn" onClick={close}>Cancel</button>
      <button type="button" className="btn" disabled={!ready} onClick={accept}>Create clip</button>
    </div>
  </PointPopover>;
}
