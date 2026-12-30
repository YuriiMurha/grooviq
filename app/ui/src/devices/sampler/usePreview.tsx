import { useLayoutEffect, useRef, useState } from "react";
import type { ChannelView } from "../../api/project";
import { Icon } from "../../kit/icons";
import { listenToOriginal } from "../../keyboard/originalKeys";
import { useSelection } from "../../layout/selection";
import { isProjectReplacementPending } from "../../project/replacement";
import { useLatest } from "../controls/gesture";
import { Segmented } from "../controls/Segmented";
import { samplerPreviews, usePatternSteps } from "../useDeviceParams";
import { sourceIdentity } from "./blockView";
import { previewPass } from "./previewPath";
import type { useSampler } from "./useSampler";

// Only the line subscribes. Position replies must not repaint the waveform.
function makeCursor() {
  let frame: number | null = null;
  const listeners = new Set<() => void>();
  return {
    read: () => frame,
    move(value: number | null) { frame = value; for (const listener of listeners) listener(); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export type PreviewCursor = ReturnType<typeof makeCursor>;

export function usePreview(channel: ChannelView, { identity, sound, view, viewCurrent }: ReturnType<typeof useSampler>,
  params: Record<string, number>) {
  const [cursor] = useState(makeCursor);
  const [playing, showPlaying] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [listening, select] = useState<string | null>(null);
  const [notice, explain] = useState<{ message: string; muted?: boolean }>();
  const play = useRef<HTMLButtonElement>(null);
  const current = useRef<{ stop: () => void; original: boolean; key?: number; pass: ReturnType<typeof previewPass> } | null>(null);
  const selected = useSelection().channel === channel.id;
  const source = sound && sourceIdentity(sound.stamp);
  const edit = JSON.stringify([identity, sound?.stamp, channel.sampler, channel.choke]);
  const original = listening === edit;
  if (listening && !original) select(null);
  const steps = usePatternSteps();
  const schedule = sound && view && { sound, bpm: view.bpm, bar: 3840 * view.beats / view.unit, steps };
  const muted = !channel.stepAudible ? "This channel is muted or another channel is soloed." : undefined;
  const prepare = (dry: boolean, loop: boolean) => schedule && previewPass(schedule, params, dry, loop);
  if (notice?.muted && notice.message !== (muted ?? prepare(original, repeat)?.reason)) explain(undefined);
  useLayoutEffect(() => {
    if (schedule) current.current?.pass.update(schedule, params);
  });

  const stop = () => {
    if (!current.current) return false;
    current.current.stop();
    return true;
  };
  useLayoutEffect(() => () => { stop(); }, [identity, source]);

  const start = (dry: boolean, loop: boolean, key?: number) => {
    stop();
    if (!sound || isProjectReplacementPending()) return;
    const pass = prepare(dry, loop);
    if (!pass) return;
    const reason = muted ?? pass.reason;
    if (reason) { explain({ message: reason, muted: true }); return; }
    explain(undefined);
    const release = samplerPreviews.start({
      kind: "preview", target: { channel: channel.id, stamp: sound.stamp },
      sound: key === undefined ? { kind: dry ? "original" : "edited" } : { kind: "originalKey", key }, repeat: loop,
    }, position => cursor.move(pass.frame(position)), message => {
      current.current = null;
      cursor.move(null);
      showPlaying(false);
      if (message) explain({ message });
    });
    current.current = { stop: release, original: dry, key, pass };
    showPlaying(true);
    return release;
  };
  const restart = useLatest(start);
  useLayoutEffect(() => {
    if (original && selected) return listenToOriginal(channel.id, key => restart.current(true, false, key));
  }, [original, selected, channel.id, restart]);
  useLayoutEffect(() => {
    if (original || !current.current?.original) return;
    if (current.current.key !== undefined) current.current.stop();
    // A trim publishes the channel before the matching sampler stamp arrives.
    else if (viewCurrent) restart.current(false, repeat);
  }, [original, repeat, restart, viewCurrent]);

  const label = playing ? "Stop preview" : "Play preview";
  const disabled = !sound || channel.missing;
  const toolbar = <div role="group" aria-label="Sample preview" className="sampler-listen"
    onKeyDown={e => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
    onClickCapture={e => (e.target as Element).closest("button")?.focus({ preventScroll: true })}>
    <button ref={play} type="button" className="dbutton listen-play" aria-label={label} disabled={disabled}
      aria-description={original ? "Original" : "Edited"} data-hint={label + (original ? " of the original file." : " of the edited sound.")}
      data-playing={playing || undefined} onClick={() => { if (!stop()) start(original, repeat); }}>
      <Icon name={playing ? "square" : "play"} />{original ? "Original" : playing ? "Stop" : "Play"}
    </button>
    <Segmented name="Preview sound" min={0} value={Number(original)} options={["Edited", "Original"]} disabled={disabled}
      does="Listen to your edit or the original file." onChange={value => {
        select(value ? edit : null);
        explain(undefined);
        if (playing && current.current?.key === undefined) start(!!value, repeat);
      }} />
    <button type="button" className="dbutton" aria-label="Repeat" aria-pressed={repeat} disabled={disabled}
      data-hint="Repeat the preview from the beginning." onClick={() => {
        setRepeat(!repeat);
        if (playing && current.current?.key === undefined) start(original, !repeat);
      }}><Icon name="repeat" /></button>
  </div>;
  const message = notice && <div className="listen-notice">
    <span role="status">{notice.message}</span>
    <button type="button" className="dbutton" aria-label="Dismiss preview message" onClick={() => {
      explain(undefined);
      play.current?.focus({ preventScroll: true });
    }}><Icon name="x" /></button>
  </div>;
  return { cursor, toolbar, stop, message };
}
