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
import { previewPath } from "./previewPath";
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

export function usePreview(channel: ChannelView, { identity, sound, view }: ReturnType<typeof useSampler>) {
  const [cursor] = useState(makeCursor);
  const [playing, showPlaying] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [listening, select] = useState<string | null>(null);
  const [notice, explain] = useState<string>();
  const current = useRef<{ stop: () => void; original: boolean; key?: number } | null>(null);
  const selected = useSelection().channel === channel.id;
  const source = sound && sourceIdentity(sound.stamp);
  const edit = JSON.stringify([identity, sound?.stamp, channel.sampler, channel.choke]);
  const original = listening === edit;
  if (listening && !original) select(null);
  const steps = usePatternSteps();
  const path = (dry: boolean) => sound && view ?
    previewPath(sound, channel.sampler, dry, view.bpm, 3840 * view.beats / view.unit, steps) : null;
  const latest = useLatest(path);

  const stop = () => {
    if (!current.current) return false;
    current.current.stop();
    return true;
  };
  useLayoutEffect(() => () => { stop(); }, [identity, source, selected]);

  const start = (dry: boolean, loop: boolean, key?: number) => {
    stop();
    if (!sound || isProjectReplacementPending()) return;
    let pass = path(dry);
    if (!pass) return;
    const reason = !channel.stepAudible ? "This channel is muted or another channel is soloed." : pass.reason;
    if (reason) { explain(reason); return; }
    explain(undefined);
    let last = 0;
    const release = samplerPreviews.start({
      kind: "preview", target: { channel: channel.id, stamp: sound.stamp },
      sound: key === undefined ? { kind: dry ? "original" : "edited" } : { kind: "originalKey", key }, repeat: loop,
    }, position => {
      if (loop && position < last) pass = latest.current(dry);
      last = position;
      cursor.move(pass?.frame(position) ?? null);
    }, message => {
      current.current = null;
      cursor.move(null);
      showPlaying(false);
      if (message) explain(message);
    });
    current.current = { stop: release, original: dry, key };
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
    else restart.current(false, repeat);
  }, [original, repeat, restart]);

  const label = playing ? "Stop preview" : "Play preview";
  const disabled = !sound || channel.missing;
  const toolbar = <div role="group" aria-label="Sample preview" className="sampler-listen"
    onClickCapture={e => (e.target as Element).closest("button")?.focus({ preventScroll: true })}>
    <button type="button" className="dbutton listen-play" aria-label={label} disabled={disabled}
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
    {notice && <div className="listen-notice"><span role="status">{notice}</span>
      <button type="button" className="dbutton" aria-label="Dismiss preview message" onClick={() => explain(undefined)}>
        <Icon name="x" /></button></div>}
  </div>;
  return { cursor, toolbar, stop };
}
