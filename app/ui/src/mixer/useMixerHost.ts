import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { mixerFaderLive, mixerFaderRelease, mixerEdit, mixerInsertDetail, mixerView } from "../api/mixer";
import { projectView } from "../api/project";
import type { LiveFrame } from "../live/decode";
import { useProject } from "../project/context";
import { registerGestureCancellation } from "../project/pending";
import { isProjectReplacing, isProjectReplacementPending, onProjectReplaceFailed, onProjectReplaced, onProjectReplacing } from "../project/replacement";
import { createMixerHost, mixerHostControls, type MixerTarget } from "./mixerHost";
import { createMixerMeterDriver, MIXER_METER_POLL_MS } from "./mixerMeterDriver";
import type { MeterSource, MixerProps } from "./mixerModel";

type MixerHostOptions = Readonly<{
  openingChannel?: number | null;
  reveal?: MixerTarget;
  latestLive?: RefObject<LiveFrame | null>;
  meters?: MeterSource;
  clearClip?: (nodeId: string) => void;
}>;

export function projectMixerHost({ stamp, runFor }: ReturnType<typeof useProject>, options: MixerHostOptions = {}) {
  return createMixerHost({
    openingChannel: options.openingChannel,
    stamp,
    runFor,
    blocked: isProjectReplacing,
    replacing: isProjectReplacementPending,
    readProject: projectView,
    readMixer: mixerView,
    readInsert: mixerInsertDetail,
    edit: mixerEdit,
    live: mixerFaderLive,
    release: mixerFaderRelease,
    clearClip: options.clearClip,
  });
}

/** Mount inside ProjectContext. The consumer owns the mixer and insert editor surfaces. */
export function useMixerHost(options: MixerHostOptions = {}) {
  const context = useProject();
  const { stamp, runFor, view } = context;
  const { latestLive, reveal } = options;
  const [meterDriver] = useState(() => createMixerMeterDriver());
  const mountedMeters = latestLive !== undefined && options.meters === undefined;
  const clearClip = mountedMeters ? meterDriver.clearClip : options.clearClip;
  const latestView = useRef(view);
  const revealSelected = useRef<() => void>(null);
  const [host] = useState(() => projectMixerHost(context, { openingChannel: options.openingChannel, clearClip }));
  useLayoutEffect(() => {
    host.connect({ stamp, runFor, clearClip, revealSelected: () => revealSelected.current?.() });
  }, [host, stamp, runFor, clearClip]);
  const state = useSyncExternalStore(host.subscribe, host.current);
  useLayoutEffect(() => {
    host.start();
    const offCancel = registerGestureCancellation(host.invalidateGestures);
    const offReplacing = onProjectReplacing(host.retire);
    const offReplaced = onProjectReplaced(host.retire);
    const offFailed = onProjectReplaceFailed(() => host.observe(latestView.current));
    return () => {
      offCancel();
      offReplacing();
      offReplaced();
      offFailed();
      host.stop();
    };
  }, [host]);
  // On mount the opening read can already serve the rack's first request.
  useLayoutEffect(() => {
    if (reveal) host.requestTrack(reveal);
  }, [host, reveal]);
  useLayoutEffect(() => {
    latestView.current = view;
    host.observe(view);
  }, [host, view]);
  useLayoutEffect(() => {
    if (!mountedMeters || !latestLive) return;
    meterDriver.start(latestLive);
    const closeScope = () => meterDriver.setScope(null);
    const offReplacing = onProjectReplacing(closeScope);
    const offReplaced = onProjectReplaced(closeScope);
    const timer = setInterval(() => { if (!document.hidden) void meterDriver.tick(); }, MIXER_METER_POLL_MS);
    return () => {
      clearInterval(timer);
      offReplacing();
      offReplaced();
      meterDriver.stop();
    };
  }, [meterDriver, mountedMeters, latestLive]);
  const binding = state.binding;
  useLayoutEffect(() => {
    if (mountedMeters) meterDriver.setScope(binding && {
      stamp: binding.stamp, masterId: binding.props.master.id, resolveTrack: binding.resolveTrack,
    });
  }, [mountedMeters, meterDriver, binding, latestLive]);

  const controls = useMemo(() => state.binding && mixerHostControls(state.binding, state.pending), [state.binding, state.pending]);
  const props: MixerProps | null = controls && {
    ...controls,
    selectedId: state.selectedId,
    error: state.error,
    meters: mountedMeters ? meterDriver.source : options.meters,
    onCommand: host.command,
  };

  const owner = state.insert;
  const loading = !owner?.detail || !host.acceptsStamp(owner.detail);
  const insert = owner && {
    ...owner,
    loading,
    pending: state.pending || loading,
    setParams: (params: readonly number[]) => host.applyInsert(owner, { kind: "setInsert", params }),
    applyPreset: (preset: string) => host.applyInsert(owner, { kind: "applyPreset", preset }),
    close: () => host.closeInsert(owner),
  };
  const routing = binding && {
    sources: binding.routing.sources,
    destinations: binding.routing.destinations,
    assign: (sourceId: string, destinationId: string) => host.assignSource(binding, sourceId, destinationId),
    addTrack: () => host.addTrack(binding),
  };
  return {
    props,
    binding,
    routing,
    loading: state.binding === null && state.error === null,
    pending: state.pending,
    error: state.error,
    insert,
    closeInsert: () => host.closeInsert(),
    refresh: host.refresh,
    revealSelected,
    resolveTrack: state.binding?.resolveTrack,
  };
}
