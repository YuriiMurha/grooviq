import { ErrorArea } from "./kit/ErrorArea";
import { AreaRecovery } from "./kit/areaRecovery";
import { recordKey } from "./find/commands";
import { useFindBindings, type FindBinding } from "./find/bindings";
import { flushSync } from "react-dom";
import { isSoundUndo } from "./browser/placementUndo";
import { useSoundPlacement } from "./browser/useSoundPlacement";
import { samplerPreviews } from "./devices/useDeviceParams";
import { arrangementHistory, stepHistoryHead } from "./api/arrangement";
import { dispatchGlobalHistory, orderHistoryStep } from "./project/globalHistory";
import { onProjectReplacing, projectGeneration } from "./project/replacement";
import { usePatterns } from "./patterns/usePatterns";
import { playlistChanged, staleArrangement } from "./playlist/refusal";
import { Playlist } from "./playlist/Playlist";
import { createRulerLive } from "./playlist/seekReceipt";
import { usePlaylist } from "./playlist/usePlaylist";
import { PatternChip } from "./patterns/PatternChip";
import { PatternModeControls, TransportMenu } from "./transport/TransportMenu";
import "./transport/topBar.css";
import { invoke } from "@tauri-apps/api/core";
import { listenEvent } from "./api/ipc";
import { installMenuHistory } from "./project/menuHistory";
import { isProjectReplacing, isProjectReplacementPending } from "./project/replacement";
import { finishAdjustments, hasPendingInput, settleProjectEdits } from "./project/pending";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  errorText,
  projectView,
  tempoLive,
  transportPlay,
  transportStop,
} from "./api/project";
import {
  SYSTEM_DEFAULT,
  audioLog,
  audioOutputs,
  audioSelect,
  audioSetGuard,
  audioSettings,
  liveEndpoint,
  onAudioEvent,
  testTone,
  type LogEntry,
  type Output,
} from "./audio";
import { AudioReplay } from "./toast/audioReplay";
import { RecordingEnd, RecordPresses } from "./hint/recordingEnd";
import { SoundAction, SoundQuestion } from "./browser/SoundAction";
import { MeterHistory, type MeterContext } from "./meter/history";
import { publishMixerMaster } from "./mixer/mixerMeterDriver";
import { connectLive } from "./live/client";
import type { LiveFrame } from "./live/decode";
import { Meter } from "./meter/Meter";
import { toneSwitch } from "./output/toneSwitch";
import { OutputChip } from "./output/OutputChip";
import { OutputPopover } from "./output/OutputPopover";
import { ProjectContext } from "./project/context";
import { AutomationCreation } from "./playlist/automation/AutomationCreation";
import { metronomeSet, onRecordingStopped, recordSet } from "./api/notes";
import { Workspace } from "./layout/Workspace";
import { ProjectMenu } from "./project/ProjectMenu";
import { SaveState } from "./project/SaveState";
import { releaseDetachedDrags, historyDragActive, invalidateRollHistory, trackDrags } from "./project/noteHistory";
import { rollEditsUnsettled } from "./roll/commitQueue";
import { isTypingTarget, modalIsOpen, shortcutFor } from "./project/shortcuts";
import { useAutosaveHealth } from "./project/useAutosaveHealth";
import { useProjectFlows } from "./project/useProjectFlows";
import { useSession } from "./project/useSession";
import { applyTheme, type ThemeApplication } from "./theme/apply";
import { resolveThemeId } from "./theme/preference";
import { bindAction, type Notify } from "./toast/action";
import { Toasts } from "./toast/Toasts";
import { addToast, type Toast } from "./toast/stack";
import { KeyboardToggle } from "./transport/KeyboardToggle";
import { MetronomeButton } from "./transport/MetronomeButton";
import { RecordButton } from "./transport/RecordButton";
import { SongReader } from "./transport/songPlayhead";
import { PlayGuard } from "./transport/playGuard";
import { TransportBar } from "./transport/TransportBar";
import { publishPlaybackStart } from "./ui/signals";

/** When no output is known yet, for the latency shift of the position. */
const FALLBACK_RATE = 48000;

const at = (selector: string) => () => document.querySelector<HTMLElement>(selector);

export function App({ resume = false }: { resume?: boolean }) {
  if (import.meta.env.MODE === "e2e") (window as Window & { __grooviqAppRender?: () => void }).__grooviqAppRender?.();
  const [outputs, setOutputs] = useState<Output[]>([]);
  const [chosen, setChosen] = useState(SYSTEM_DEFAULT);
  const [guard, setGuard] = useState(true);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [open, setOpen] = useState(false);
  const outputAnchor = useRef<HTMLDivElement>(null);
  const [panelControls, setPanelControls] = useState<HTMLDivElement | null>(null);
  const [appearance, setAppearance] = useState<ThemeApplication>(() => ({
    theme: resolveThemeId(document.documentElement.dataset.theme),
    status: "applied",
  }));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tone, setTone] = useState(false);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  // Bumped whenever the transport stops (or the project is replaced): the typing keyboard lets go
  // of every held key then.
  const [releaseKeys, setReleaseKeys] = useState(0);
  const releaseHeld = useCallback(() => setReleaseKeys((n) => n + 1), []);
  // Doubts "stopped" frames right after a Play (they may predate it).
  const playGuard = useRef(new PlayGuard());
  const [latencyFrames, setLatencyFrames] = useState<number | null>(null);
  const latest = useRef<LiveFrame | null>(null);
  const positionChangedRef = useRef<(() => void) | null>(null);
  const [rulerLive] = useState(createRulerLive);
  const [meterHistory] = useState(() => new MeterHistory());
  const meterContext = useRef<MeterContext>({});
  const outputRequest = useRef(0);
  const nextToast = useRef(0);
  const audioReplay = useRef(new AudioReplay());
  // The typing keyboard is on by default; R records only while it is off.
  const [keyboard, setKeyboard] = useState(true);
  const keyboardRef = useRef(true);
  const [metronome, setMetronome] = useState(false);

  const refreshOutputs = useCallback((active: () => boolean = () => true) => {
    const request = ++outputRequest.current;
    audioOutputs().then((outputs) => {
      if (!active() || request !== outputRequest.current) return;
      const output = outputs.find((o) => o.current);
      const context = { id: output?.id, rate: output?.sampleRate };
      if (context.id !== meterContext.current.id || !Object.is(context.rate, meterContext.current.rate)) {
        meterHistory.reset();
      }
      meterContext.current = context;
      setOutputs(outputs);
    }, () => {});
  }, [meterHistory]);
  const refresh = useCallback(() => {
    refreshOutputs();
    audioLog().then(setLog, () => {});
  }, [refreshOutputs]);

  const toast = useCallback<Notify>((message, warn, command, detail) => {
    const id = nextToast.current++;
    const action = command && bindAction(command);
    setToasts(all => addToast(all, { id, message, warn, action, detail }));
  }, []);
  const dismissToast = useCallback((id: number) => setToasts(all => all.filter(t => t.id !== id)), []);
  const openSettings = () => { refresh(); setOpen(true); };

  const [testSignal] = useState(() => toneSwitch(testTone, setTone));
  const toneFailed = useCallback((error: unknown, on: boolean) => {
    toast(String(error), true);
    if (!on) {
      // After a reload there is no opener for the popover to return to.
      if (document.activeElement === document.body) outputAnchor.current?.querySelector("button")?.focus({ preventScroll: true });
      setOpen(true);
    }
  }, [toast]);
  const session = useSession(toast);
  const { view } = session;
  const patterns = usePatterns({ view, publishPatterns: session.publishPatterns, enqueue: session.enqueue, run: session.context.run });
  const playlist = usePlaylist(session);
  const sounds = useSoundPlacement(session, playlist, toast);
  const { cancelDrag, model } = sounds;
  const recover = useCallback(() => {
    releaseDetachedDrags();
    releaseHeld();
    cancelDrag();
    model.stop();
  }, [releaseHeld, cancelDrag, model]);
  useEffect(() => () => { void testSignal.stop(toneFailed); }, [testSignal, toneFailed]);
  useLayoutEffect(() => {
    const disconnect = samplerPreviews.connect(sounds.model);
    const off = onProjectReplacing(samplerPreviews.stop);
    window.addEventListener("pagehide", samplerPreviews.stop);
    return () => { off(); disconnect(); window.removeEventListener("pagehide", samplerPreviews.stop); };
  }, [sounds.model]);
  const { historyStamp, publishHistory, seek } = playlist;
  const [songReader] = useState(() => new SongReader());
  useLayoutEffect(() => {
    const { snapshot, requiresRefresh } = playlist.state;
    const current = view && snapshot?.generation === view.generation && !requiresRefresh && patterns.mode === "song";
    songReader.update(current ? snapshot : null, view?.pattern.id ?? 0, view?.pattern.steps ?? 0);
  }, [songReader, view, playlist.state, patterns.mode]);
  const seekSong = useCallback<typeof seek>(async (stamp, tick) => {
    const id = await seek(stamp, tick);
    if (id !== undefined) songReader.admittedSeek(id, tick);
    return id;
  }, [seek, songReader]);
  const resetRulerLive = useCallback(() => {
    songReader.reset();
    rulerLive.reset();
  }, [songReader, rulerLive]);
  useEffect(() => onProjectReplacing(resetRulerLive), [resetRulerLive]);

  // A project that is replaced must not go on playing, nor keep notes held on its channels.
  const stopIfPlaying = useCallback(async () => {
    releaseHeld();
    if (playingRef.current) {
      await transportStop().catch(() => {});
      playingRef.current = false;
      setPlaying(false);
    }
  }, [releaseHeld]);
  const flows = useProjectFlows({
    resume,
    view, playlist,
    adopt: session.adopt,
    enqueue: session.enqueue,
    toast,
    stopIfPlaying,
    unsettled: () => sounds.unsettled() || session.unsettled() || rollEditsUnsettled() || patterns.unsettled() || playlist.unsettled(),
    settle: settleProjectEdits,
    settleReplacement: () => settleProjectEdits(playlist.settleMedia),
  });
  const { perform, modalOpen } = flows;

  const setPlayingNow = useCallback((on: boolean) => {
    playingRef.current = on;
    setPlaying(on);
  }, []);
  const play = useCallback(() => {
    transportPlay().then(
      () => {
        playGuard.current.played();
        setPlayingNow(true);
      },
      (e: unknown) => toast(errorText(e), true),
    );
  }, [setPlayingNow, toast]);
  const stop = useCallback(() => {
    samplerPreviews.stop();
    // Every Stop that succeeds lets go of held keys, whether or not the UI thought it played.
    transportStop().then(
      () => {
        setPlayingNow(false);
        releaseHeld();
      },
      (e: unknown) => toast(errorText(e), true),
    );
  }, [setPlayingNow, releaseHeld, toast]);

  // The window title: "name — Grooviq", with a bullet while there are unsaved changes.
  const projectName = view?.name;
  const dirty = view?.dirty;
  useEffect(() => {
    if (projectName === undefined) return;
    const title = `${dirty ? "• " : ""}${projectName} — Grooviq`;
    document.title = title;
    try {
      getCurrentWindow().setTitle(title).catch(() => {});
    } catch {
      /* not inside the Tauri shell (a plain browser) */
    }
  }, [projectName, dirty]);

  const recording = view?.recording ?? false;
  useEffect(() => { keyboardRef.current = keyboard; }, [keyboard]);
  const runCommand = session.context.run;
  const { undoLine } = session;
  const { stamp, acceptedView } = session.context;
  const [recordingEnd] = useState(() => new RecordingEnd());
  const [recordPresses] = useState(() => new RecordPresses());
  const toggleRecord = useCallback((shown = recording) => {
    const origin = stamp();
    void recordPresses.toggle(origin, shown, on => runCommand(async () => {
      if (on) await recordingEnd.waitForSent();
      const current = acceptedView?.();
      if (isProjectReplacementPending() || projectGeneration() !== origin.replacements ||
          current?.generation !== origin.generation) {
        throw new Error("The project changed. Check recording in the current project.");
      }
      if (current.recording === on) return current;
      const view = await recordSet(on);
      if (view.recording) return view;
      try {
        return await recordingEnd.finish();
      } catch (error) {
        toast(errorText(error), true);
        return undoLine.withoutHead(view);
      }
    }));
  }, [acceptedView, recording, recordingEnd, recordPresses, runCommand, stamp, toast, undoLine]);
  // Recording switched itself off (the pattern is full): say what was lost, show it off.
  useEffect(() => {
    const listening = onRecordingStopped((s) => {
      toast(s.message, true);
      void runCommand(projectView);
    });
    return () => {
      listening.then((stop) => stop());
    };
  }, [runCommand, toast]);
  // Text/menu routing stays outside this shared project-history command.
  const soundHistory = useRef<Promise<void> | null>(null);
  const stepHistory = useCallback((redo: boolean, token?: string) => {
    if (isProjectReplacing() || historyDragActive()) return;
    const origin = session.context.stamp();
    const current = () => !isProjectReplacementPending() && projectGeneration() === origin.replacements &&
      session.latest.current.view?.generation === origin.generation;
    const previous = soundHistory.current;
    const involvesSound = previous || sounds.model.pendingUndo.snapshot() || isSoundUndo(token);
    const blocked = involvesSound ? () => historyDragActive() || modalIsOpen() : historyDragActive;
    const available = () => current() && !isProjectReplacing() && !blocked();
    const run = async () => {
      if (!available()) return;
      if (!redo && (sounds.model.pendingUndo.snapshot() || isSoundUndo(token))) {
        finishAdjustments();
        const resolved = await sounds.model.undoPending(token);
        if (resolved === null || !available()) return;
        token = resolved;
      }
      await dispatchGlobalHistory(origin, redo, {
        isCurrent: current,
        blocked,
        settle: settleProjectEdits,
        ordered: command => orderHistoryStep(
          still => session.history(origin, command, still, invalidateRollHistory, publishHistory), current,
        ),
        stamp: historyStamp,
        invoke: arrangementHistory, invokeHead: stepHistoryHead,
        notSent: () => toast(redo ? "Redo didn't run. Try again." : "Undo didn't run. Try again.", true),
      }, token).then((reply) => {
        if (!current()) return;
        if (reply.status === "applied" && reply.appliedToken) {
          const notice = sounds.notices.snapshot();
          if (notice?.kind === "added" && notice.token === reply.appliedToken) sounds.notices.hide(notice);
        }
        const step = redo ? "Redo" : "Undo";
        if (reply.status === "refused") toast(reply.message === staleArrangement ? playlistChanged : reply.message, true);
        else if (reply.status === "unsettled") toast(`${step} didn’t run because an earlier edit failed. Check your last change before trying again.`, true);
        else if (reply.status === "applied" && reply.missingPattern) {
          toast(`${step} went through, but the pattern it changed is gone.`, true);
          void patterns.reload();
        }
      }, (error: unknown) => { if (current()) toast(errorText(error), true); });
    };
    // A second press must see both the remaining sounds and the native
    // head left by the first press. Keep ordinary history on its usual path.
    if (!involvesSound) return run();
    const turn = previous ? previous.then(run) : run();
    soundHistory.current = turn;
    return turn.finally(() => {
      if (soundHistory.current === turn) soundHistory.current = null;
    });
  }, [session, toast, historyStamp, publishHistory, sounds.model, sounds.notices, patterns]);
  useEffect(() => trackDrags(window), []);
  const menuHistoryAction = useRef(stepHistory);
  useLayoutEffect(() => { menuHistoryAction.current = stepHistory; }, [stepHistory]);
  useEffect(() => {
    const sync = () => {
      const text = isTypingTarget(document.activeElement, "project");
      void invoke("edit_history_enabled", {
        undo: text ? (document.queryCommandEnabled?.("undo") ?? false) : Boolean(view?.projectCanUndo || sounds.model.pendingUndo.snapshot()),
        redo: text ? (document.queryCommandEnabled?.("redo") ?? false) : Boolean(view?.projectCanRedo),
      }).catch(() => {});
    };
    const off = sounds.model.pendingUndo.subscribe(sync);
    sync();
    document.addEventListener("focusin", sync);
    document.addEventListener("input", sync);
    document.addEventListener("selectionchange", sync);
    return () => {
      off();
      document.removeEventListener("focusin", sync);
      document.removeEventListener("input", sync);
      document.removeEventListener("selectionchange", sync);
    };
  }, [view?.projectCanUndo, view?.projectCanRedo, sounds.model]);
  useEffect(() => {
    const router = installMenuHistory(document, (redo) => menuHistoryAction.current(redo), () => modalIsOpen());
    let disposed = false;
    const listening = listenEvent("edit-history", ({ payload }) => {
      if (!disposed && typeof payload === "boolean") router.dispatch(payload);
    });
    return () => {
      disposed = true;
      router.dispose();
      void listening.then((stop) => stop());
    };
  }, []);
  const toggleMetronome = () => {
    const on = !metronome;
    metronomeSet(on).then(() => setMetronome(on), (e: unknown) => toast(errorText(e), true));
  };

  // Shortcuts. They stand aside while a dialog is open.
  const modalRef = useRef(false);
  useEffect(() => {
    modalRef.current = modalOpen;
  }, [modalOpen]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (modalRef.current || modalIsOpen()) return;
      const action = shortcutFor(e, navigator.platform, keyboardRef.current);
      if (!action) return;
      e.preventDefault();
      // A held key repeats: one save (or open, export...) per press, not one per repeat.
      if (e.repeat) return;
      if (action === "playStop") (playingRef.current ? stop : play)();
      else if (action === "record") toggleRecord();
      else if (action === "undo" || action === "redo") stepHistory(action === "redo");
      else perform(action);
    };
    // A focused button presses itself when Space is released: play/stop took that key.
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " " && !modalRef.current && !modalIsOpen() && !isTypingTarget(e.target) && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [perform, play, stop, toggleRecord, stepHistory]);

  const loadSettings = useCallback(() => {
    audioSettings().then((settings) => {
      setChosen(settings.output);
      setGuard(settings.guard);
    }, () => {});
  }, []);

  // Subscribe before reading history: native logs each event before emitting it.
  useEffect(() => {
    let active = true;
    const refreshAudio = () => {
      meterHistory.reset();
      meterContext.current = {};
      refreshOutputs(() => active);
      audioLog().then((entries) => { if (active) setLog(entries); }, () => {});
    };
    refreshOutputs(() => active);
    audioSettings().then((settings) => {
      if (!active) return;
      setChosen(settings.output);
      setGuard(settings.guard);
    }, () => {});
    const stop = audioReplay.current.connect(onAudioEvent, async () => {
      const entries = await audioLog();
      if (active) setLog(entries);
      return entries;
    }, toast, refreshAudio);
    return () => { active = false; stop(); };
  }, [toast, refreshOutputs, meterHistory]);

  const backup = useAutosaveHealth(toast);

  // Capture each meter observation before latest is overwritten; the rest becomes state only
  // when it changes.
  useEffect(() => {
    let disconnect: (() => void) | null = null;
    let cancelled = false;
    liveEndpoint().then(
      (endpoint) => {
        if (cancelled) return;
        disconnect = connectLive(endpoint, (frame) => {
          meterHistory.push(frame, meterContext.current, performance.now());
          const before = latest.current;
          latest.current = frame;
          songReader.observe(frame);
          if (before?.positionTicks !== frame.positionTicks ||
              before.outputLatencyFrames !== frame.outputLatencyFrames ||
              before.playing !== frame.playing) {
            positionChangedRef.current?.();
          }
          publishMixerMaster(latest, frame);
          if (!isProjectReplacementPending()) {
            rulerLive.observe(Number(frame.positionTicks), frame.appliedSeekId);
          }
          if (before?.tone !== frame.tone) void testSignal.observe(frame.tone, toneFailed);
          const believed = playGuard.current.believe(frame.playing);
          if (frame.playing) {
            // A Play the UI did not send (another window): followed on the edge.
            if (before?.playing !== true) {
              publishPlaybackStart();
              playingRef.current = true;
              setPlaying(true);
            }
          } else if (believed && (before?.playing === true || playingRef.current)) {
            // The engine stopped: seen as an edge, or only against the UI's own state (a stall,
            // a stop the UI did not ask for). The UI follows and lets go of held keys.
            if (playingRef.current) samplerPreviews.stop();
            playingRef.current = false;
            setPlaying(false);
            releaseHeld();
          }
          if (before?.outputLatencyFrames !== frame.outputLatencyFrames) {
            setLatencyFrames(frame.outputLatencyFrames);
          }
        }, { onConnectionChange: () => {
          meterHistory.reset();
          resetRulerLive();
        } });
      },
      (e: unknown) => toast(`Live meters are off: ${String(e)}`, true),
    );
    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [toast, releaseHeld, meterHistory, resetRulerLive, songReader, rulerLive, testSignal, toneFailed]);

  const current = outputs.find((o) => o.current) ?? null;
  const latencyMs =
    current && latencyFrames !== null ? Math.round((latencyFrames / current.sampleRate) * 1000) : null;

  const toggleKeyboard = () => setKeyboard(on => !on);
  const close = useCallback(() => {
    void testSignal.stop(toneFailed);
    setOpen(false);
  }, [testSignal, toneFailed]);
  const toggleOpen = () => {
    if (open) close();
    else openSettings();
  };
  // A failed change shows why and puts the saved settings back.
  const fail = (e: unknown) => {
    toast(String(e), true);
    loadSettings();
  };

  const select = (id: string) => {
    setChosen(id);
    audioSelect(id).then(refresh, fail);
  };
  const changeGuard = (on: boolean) => {
    setGuard(on);
    audioSetGuard(on).then(refresh, fail);
  };
  const sampleRate = current?.sampleRate ?? FALLBACK_RATE;
  const rackError = useCallback((message: string) => toast(message, true), [toast]);

  const control = (selector: string): FindBinding => ({
    anchor: at(selector),
    run: () => {
      const field = at(selector)();
      if (field instanceof HTMLButtonElement) field.click();
      else field?.focus();
    },
  });
  const option = (selector: string): FindBinding => ({
    anchor: () => at(selector)() ?? at(".toolbar-audio .chip")(), reveal: openSettings,
    run: () => {
      flushSync(openSettings);
      const target = at(selector)();
      target?.scrollIntoView({ block: "nearest" });
      target?.focus({ preventScroll: true });
    },
  });
  const undo = at(".undo-button");
  useFindBindings({
    play: { anchor: at(".transport-btn.play"), run: play },
    stop: { anchor: at('.transport-btn[aria-label="Stop"]'), run: stop },
    record: { anchor: at(".transport-btn.record"), shortcut: keyboard ? undefined : recordKey,
      get label() { return (recordPresses.get() ?? recording) ? "Stop recording" : "Record"; },
      run: () => toggleRecord(recordPresses.get() ?? recording) },
    undo: { anchor: undo, run: () => undo()?.click(),
      get label() { return undo()?.getAttribute("aria-label") ?? "Undo"; },
      get disabled() {
        if (hasPendingInput()) return "Wait for the last change to save.";
        if (undo()?.getAttribute("aria-disabled") === "false") return undefined;
        const state = undoLine.snapshot();
        if (state === "adjusting" || state === "reading") return "Wait for the last change to save.";
        return recording ? "Recording…" : "Nothing to undo.";
      } },
    redo: { anchor: undo, run: () => stepHistory(true), disabled: view?.projectCanRedo ? undefined : "Nothing to redo." },
    tempo: control(".bpm-field"), beats: control(".signature-choice:first-of-type button"),
    unit: control(".signature-choice:last-of-type button"), length: control(".pattern-length input"), swing: control(".swing input"),
    output: { anchor: at(".toolbar-audio .chip"), run: openSettings },
    tone: { ...option(".popover .tone"), label: tone ? "Stop test tone" : "Test tone",
      run: () => { flushSync(openSettings); void testSignal.toggle(toneFailed); } },
    appearance: option(".theme-options input:checked"), midi: option(".popover .midi"), log: option(".popover .log"),
  });

  const area = (name: string, children: ReactNode, actions?: ReactNode) =>
    <ErrorArea name={name} resetKey={view?.generation} actions={actions}>{children}</ErrorArea>;

  return (
    <ProjectContext.Provider value={session.context}>
      <AreaRecovery.Provider value={recover}>
      <AutomationCreation onError={rackError} model={playlist} rulerPosition={rulerLive.position}>
      <div className="app">
        <header className="toolbar">
          {view && (
            <div className="toolbar-project">
              {area("The project menu", <ProjectMenu name={view.name} platform={navigator.platform} onAction={perform} onSettings={openSettings} onError={rackError} />, <button className="btn" onClick={() => perform("save")}>Save</button>)}
              {area("The save indicator", <SaveState
                dirty={view.dirty}
                untitled={view.path === null}
                cleanSince={session.cleanSince}
                autosavedAt={flows.autosavedAt ?? view.autosavedAt}
                backup={backup}
                onSaveAs={() => perform("saveAs")}
              />)}
            </div>
          )}
          {view && <ErrorArea name="The transport" resetKey={view.generation} actions={<>
            <button className="btn" onClick={play}>Play</button>
            <button className="btn" onClick={stop}>Stop</button>
          </>}>
            <TransportBar
              view={view}
              playing={playing}
              latest={latest}
              positionChangedRef={positionChangedRef}
              sampleRate={sampleRate}
              playMode={patterns.mode}
              modeControls={<PatternModeControls picker={patterns} />}
              onPlay={play}
              onStop={stop}
              onTempo={{
                enqueue: session.enqueue,
                commit: (bpm) => session.apply({ kind: "setTempo", bpm }),
                live: (bpm) => tempoLive(view.generation, bpm).then(() => true, (e: unknown) => {
                  if (bpm === null && session.latest.current.view?.generation === view.generation) toast(errorText(e), true);
                  return false;
                }),
              }}
              onSignature={(beats, unit) => void session.apply({ kind: "setTimeSignature", beats, unit })}
              extra={
                <>
                  <RecordButton recording={recording} presses={recordPresses} onToggle={toggleRecord} />
                  <MetronomeButton on={metronome} onToggle={toggleMetronome} />
                  <KeyboardToggle on={keyboard} onToggle={toggleKeyboard} />
                </>
              }
            />
          </ErrorArea>}
          {view && <>
            {area("The pattern picker", <PatternChip key={view.generation} picker={patterns} />)}
            <div className="panel-controls" ref={setPanelControls} />
            {area("The transport menu", <TransportMenu picker={patterns} metronome={metronome} keyboard={keyboard}
              onMetronome={toggleMetronome} onKeyboard={toggleKeyboard} onError={rackError} />)}
          </>}
          <div className="toolbar-audio">
            <div className="chip-anchor" ref={outputAnchor}>
              {area("The output selector", <OutputChip output={current} latencyMs={latencyMs} open={open} onToggle={toggleOpen} />)}
              {open && <ErrorArea name="Output settings" resetKey={view?.generation} onFailure={() => void testSignal.stop(toneFailed)}>
                <OutputPopover
                  anchor={outputAnchor}
                  outputs={outputs}
                  tone={tone}
                  onTone={() => void testSignal.toggle(toneFailed)}
                  chosen={chosen}
                  guard={guard}
                  log={log}
                  appearance={appearance}
                  onTheme={(id) => setAppearance(applyTheme(id))}
                  onSelect={select}
                  onGuard={changeGuard}
                  onClose={close}
                />
              </ErrorArea>}
            </div>
            {area("The meter", <Meter history={meterHistory} />)}
          </div>
        </header>
        <main className="stage">
          {!view && session.initialLoad !== "settled" && (
            <div className="stage-loading" role="status">
              {session.initialLoad === "slow" ? "Loading project…" : null}
            </div>
          )}
          {view && <Workspace sounds={sounds} outputId={current?.id} panelControls={panelControls} playlist={<Playlist rulerLive={rulerLive} model={{ ...playlist, seek: seekSong }} patterns={patterns.state.canonical} bpm={view.bpm} beats={view.timeSignature.beats} unit={view.timeSignature.unit} notifyAudioDrop={message => toast(message, false)} />} latest={latest} sampleRate={sampleRate} playMode={patterns.mode} songReader={songReader} onError={rackError} keyboard={keyboard} playing={playing} releaseKeys={releaseKeys} />}
        </main>
        <SoundQuestion question={sounds.question} />
        {area("The hint bar", <SoundAction model={sounds.model} notices={sounds.notices} preview={sounds.preview}
          history={{ line: session.undoLine, undo: token => stepHistory(false, token),
            patterns: patterns.state.canonical, view }} />, <button className="btn" onClick={() => void stepHistory(false)}>Undo</button>)}
        {area("The notifications", <Toasts toasts={toasts} onDismiss={dismissToast}
          execute={command => command === "settings" ? openSettings() : perform(command)} />)}
        <ErrorArea name="The project dialog" key={view?.generation ?? 0} resetKey={modalOpen ? 1 : undefined}
          onFailure={flows.cancelDialog} onRetry={flows.retryDialog}>
          {flows.dialogs}
        </ErrorArea>
      </div>
      </AutomationCreation>
      </AreaRecovery.Provider>
    </ProjectContext.Provider>
  );
}
