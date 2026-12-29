import { useCallback, useEffect, useRef, useState } from "react";
import { useLatest } from "../../devices/controls/gesture";
import { useKeyAdjustment } from "../../project/keyAdjustment";
import { useSubmittedValue } from "../../rack/useSubmittedValue";
import type { PlaylistResult } from "../store";
import { Slider } from "../../kit/Slider";
import type { ArrangementStamp } from "../../api/arrangement";
import { registerGestureCancellation } from "../../project/pending";
import { isProjectReplacing, isProjectReplacementPending } from "../../project/replacement";
import { modalIsOpen } from "../../project/shortcuts";
import { advanceSliderStamp, audioInspectorEdit, audioInspectorInfo, clipFrames, formatFade, MAX_GAIN, sameInspectorStamp, sliderDraftAt,
  type InspectorAsset, type InspectorClip, type InspectorResize, type SliderDraft, type SliderField } from "./inspector";

type Props = {
  clip: InspectorClip;
  asset: InspectorAsset;
  stamp: ArrangementStamp;
  disabled: boolean;
  bpm: number;
  beats: number;
  unit: number;
  canFollow: (stamp: ArrangementStamp) => boolean;
  onAdjust: (stamp: ArrangementStamp, edit: Pick<SliderDraft, "field" | "value">) => Promise<PlaylistResult>;
  onEdit: (stamp: ArrangementStamp, operation: InspectorResize) => void;
};

type Drag = { stamp: ArrangementStamp; id: number; field: SliderField; keyed: boolean; listeners: AbortController };

const adjustmentKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
const sliders = [["gain", "Gain"], ["fadeIn", "Fade in"], ["fadeOut", "Fade out"]] as const;

export function AudioClipInspector({ clip, asset, stamp, disabled, bpm, beats, unit, canFollow, onAdjust, onEdit }: Props) {
  const [preview, setPreview] = useState<SliderDraft | null>(null);
  const draft = useRef<SliderDraft | null>(null);
  const drag = useRef<Drag | null>(null);
  const keys = useKeyAdjustment();
  const key = useRef<{ name: string; repeat: boolean } | null>(null);

  const clear = useCallback(() => {
    draft.current = null;
    setPreview(null);
  }, []);
  const cancel = useCallback(() => {
    key.current = null;
    keys.cancel();
    // A native range can still emit input while the cancelled press is held.
    drag.current?.listeners.abort();
    clear();
  }, [clear, keys]);
  useEffect(() => {
    const unregister = registerGestureCancellation(cancel);
    const observer = new MutationObserver(() => { if (modalIsOpen()) cancel(); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open", "aria-modal"] });
    window.addEventListener("blur", cancel);
    return () => {
      drag.current?.listeners.abort();
      unregister();
      window.removeEventListener("blur", cancel);
      observer.disconnect();
    };
  }, [cancel]);

  const origin = (): ArrangementStamp => ({ generation: stamp.generation, revision: stamp.revision });
  const available = (from: ArrangementStamp) => !modalIsOpen() && !isProjectReplacementPending()
    && sameInspectorStamp(from, stamp) && (canFollow(from) || (!disabled && !isProjectReplacing()));
  const sliderDisabled = disabled && !canFollow(stamp);

  const send = async (edit: SliderDraft) => {
    const result = await onAdjust(edit.stamp, { field: edit.field, value: edit.value });
    if (result.status !== "applied" || result.afterRefusal) return;
    const held = drag.current;
    if (held) held.stamp = advanceSliderStamp(held.stamp, edit.stamp, result.reply);
    const pending = draft.current;
    if (pending) {
      const next = advanceSliderStamp(pending.stamp, edit.stamp, result.reply);
      if (next !== pending.stamp) {
        draft.current = { ...pending, stamp: next };
        setPreview(draft.current);
      }
    }
  };
  const controls = {
    gain: useSubmittedValue<SliderDraft>({ field: "gain", value: clip.content.gain, stamp }, send),
    fadeIn: useSubmittedValue<SliderDraft>({ field: "fadeIn", value: clip.content.fadeIn, stamp }, send),
    fadeOut: useSubmittedValue<SliderDraft>({ field: "fadeOut", value: clip.content.fadeOut, stamp }, send),
  };
  const take = (field: SliderField) => {
    const pending = draft.current;
    if (pending?.field !== field) return;
    clear();
    if (available(pending.stamp)) controls[field][1](pending);
  };
  const latest = useLatest(take);

  const beginDrag = (field: SliderField, id: number) => {
    drag.current?.listeners.abort();
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    // WebKit can move focus to the body while its native thumb is dragging.
    window.addEventListener("keydown", event => {
      if (event.key !== "Escape" || modalIsOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }, options);
    // A release outside the window need not deliver pointerup or pointercancel.
    window.addEventListener("pointermove", event => {
      if (event.pointerId === id && event.buttons === 0) {
        listeners.abort();
        if (!drag.current?.keyed) clear();
        drag.current = null;
      }
    }, options);
    drag.current = { stamp: origin(), id, field, keyed: false, listeners };
  };

  const info = audioInspectorInfo(clip.content, asset, bpm, beats, unit);
  return <fieldset className="playlist-audio-inspector" aria-disabled={sliderDisabled} aria-label="Audio clip inspector">
    <div className="playlist-audio-controls">
      {sliders.map(([field, label]) => {
        const gain = field === "gain";
        const value = (!sliderDisabled ? sliderDraftAt(preview, field, stamp)?.value : undefined) ?? controls[field][0].value;
        const display = gain ? String(Number(value.toFixed(2))) : formatFade(value, asset.sourceRate);
        return <label key={field}>
          <span>{label}</span><span className="playlist-audio-value" aria-hidden="true">{display}</span>
          <Slider aria-label={label} aria-disabled={sliderDisabled} aria-valuetext={display} min={0} max={gain ? MAX_GAIN : clipFrames(clip.content)}
            step={gain ? 0.01 : 1} value={value}
            onInput={event => {
              const held = drag.current;
              const from = held?.stamp ?? sliderDraftAt(draft.current, field, stamp)?.stamp ?? origin();
              if (held?.listeners.signal.aborted || !available(from)) { cancel(); return; }
              const next: SliderDraft = { field, value: event.currentTarget.valueAsNumber, stamp: from };
              const press = key.current;
              if (press && !held) {
                keys.input(press.name, press.repeat, next.value, () => ({
                  alive: () => draft.current?.field === field,
                  input: value => {
                    draft.current = { field, stamp: draft.current?.field === field ? draft.current.stamp : from, value };
                    setPreview(draft.current);
                    return true;
                  },
                  commit: () => {
                    if (drag.current?.field !== field) latest.current(field);
                  },
                  cancel: clear,
                }));
              } else {
                draft.current = next;
                setPreview(next);
              }
            }}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey || !available(stamp)) {
                event.preventDefault();
                return;
              }
              if (draft.current?.field !== field) keys.finish();
              key.current = null;
              // The same slider takes over an unreleased key. Let WebKit capture its native thumb.
              beginDrag(field, event.pointerId);
              keys.finish();
            }}
            onPointerUp={event => {
              const held = drag.current;
              if (held?.id !== event.pointerId) return;
              held.listeners.abort();
              drag.current = null;
              take(field);
            }}
            onPointerCancel={event => {
              if (drag.current?.id === event.pointerId) cancel();
            }}
            onBlur={() => {
              key.current = null;
              keys.finish();
              // WebKit blurs a focused range on press. Keep its keyboard draft
              // in the drag so committing it here cannot invalidate the drag.
              if (drag.current?.field === field) {
                if (!drag.current.keyed) return;
                drag.current.listeners.abort();
                drag.current = null;
              }
              take(field);
            }}
            onKeyDown={event => {
              // A key can follow a missed release or adjust a thumb that is still held.
              if (adjustmentKeys.has(event.key)) {
                if (!available(stamp)) { event.preventDefault(); return; }
                key.current = { name: event.key, repeat: event.repeat };
                if (drag.current?.listeners.signal.aborted) drag.current = null;
                else if (drag.current) drag.current.keyed = true;
              }
              if (event.key === "Escape") cancel();
              if (event.key === "Enter") { event.preventDefault(); keys.finish(); take(field); }
            }}
            onKeyUp={event => { if (key.current?.name === event.key) key.current = null; }} />
        </label>;
      })}
      <button type="button" aria-pressed={clip.content.reverse}
        aria-disabled={disabled}
        onClick={() => {
          if (disabled || isProjectReplacing() || modalIsOpen()) return;
          const operation = audioInspectorEdit(clip, { field: "reverse", value: !clip.content.reverse });
          if (operation) onEdit(origin(), operation);
        }}>Reverse</button>
    </div>
    <dl className="playlist-audio-info">
      <div><dt>Length</dt><dd>{info.seconds}</dd><dd>{info.musicalLength}</dd></div>
      <div><dt>Source</dt><dd>{asset.sourceRate.toLocaleString()} Hz</dd><dd>{asset.sourceFrames.toLocaleString()} frames</dd></div>
      <div><dt>Original tempo</dt><dd>{info.originalTempo}</dd></div>
      <div><dt>Original key</dt><dd>{info.originalKey}</dd></div>
    </dl>
  </fieldset>;
}
