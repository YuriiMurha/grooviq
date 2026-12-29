import { useCallback, useEffect, useRef, useState } from "react";
import { Slider } from "../../kit/Slider";
import type { ArrangementStamp } from "../../api/arrangement";
import { registerGestureCancellation } from "../../project/pending";
import { isProjectReplacing } from "../../project/replacement";
import { modalIsOpen } from "../../project/shortcuts";
import { audioInspectorEdit, audioInspectorInfo, clipFrames, formatFade, MAX_GAIN, sameInspectorStamp, sliderDraftAt,
  type InspectorAsset, type InspectorClip, type InspectorEdit, type InspectorResize, type SliderDraft, type SliderField } from "./inspector";

type Props = {
  clip: InspectorClip;
  asset: InspectorAsset;
  stamp: ArrangementStamp;
  disabled: boolean;
  bpm: number;
  beats: number;
  unit: number;
  onEdit: (stamp: ArrangementStamp, operation: InspectorResize) => void;
};

type Drag = { stamp: ArrangementStamp; id: number; field: SliderField; keyed: boolean; listeners: AbortController };

const adjustmentKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
const sliders = [["gain", "Gain"], ["fadeIn", "Fade in"], ["fadeOut", "Fade out"]] as const;

export function AudioClipInspector({ clip, asset, stamp, disabled, bpm, beats, unit, onEdit }: Props) {
  const [preview, setPreview] = useState<SliderDraft | null>(null);
  const draft = useRef<SliderDraft | null>(null);
  const drag = useRef<Drag | null>(null);

  const clear = useCallback(() => {
    draft.current = null;
    setPreview(null);
  }, []);
  const cancel = useCallback(() => {
    // A native range can still emit input while the cancelled press is held.
    drag.current?.listeners.abort();
    clear();
  }, [clear]);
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
  const blocked = () => disabled || isProjectReplacing() || modalIsOpen();
  const current = (from: ArrangementStamp) => sameInspectorStamp(from, stamp) && !blocked();

  const submit = (edit: InspectorEdit, from: ArrangementStamp) => {
    if (!current(from)) return;
    const operation = audioInspectorEdit(clip, edit);
    if (operation) onEdit(from, operation);
  };
  const take = (field: SliderField) => {
    const pending = draft.current;
    if (pending?.field !== field) return;
    // Enter can be followed by blur. Consume the draft before either can submit it again.
    clear();
    submit(pending, pending.stamp);
  };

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
  return <fieldset className="playlist-audio-inspector" aria-disabled={disabled} aria-label="Audio clip inspector">
    <div className="playlist-audio-controls">
      {sliders.map(([field, label]) => {
        const gain = field === "gain";
        const value = (!disabled ? sliderDraftAt(preview, field, stamp)?.value : undefined) ?? clip.content[field];
        const display = gain ? String(Number(value.toFixed(2))) : formatFade(value, asset.sourceRate);
        return <label key={field}>
          <span>{label}</span><span className="playlist-audio-value" aria-hidden="true">{display}</span>
          <Slider aria-label={label} aria-disabled={disabled} aria-valuetext={display} min={0} max={gain ? MAX_GAIN : clipFrames(clip.content)}
            step={gain ? 0.01 : 1} value={value}
            onInput={event => {
              const held = drag.current;
              const from = held?.stamp ?? sliderDraftAt(draft.current, field, stamp)?.stamp ?? origin();
              if (held?.listeners.signal.aborted || !current(from)) { cancel(); return; }
              const next: SliderDraft = { field, value: event.currentTarget.valueAsNumber, stamp: from };
              draft.current = next;
              setPreview(next);
            }}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey || blocked()) {
                event.preventDefault();
                return;
              }
              // Capturing here prevents WebKit's native range thumb from dragging.
              beginDrag(field, event.pointerId);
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
              if (drag.current && adjustmentKeys.has(event.key)) {
                if (drag.current.listeners.signal.aborted) drag.current = null;
                else drag.current.keyed = true;
              }
              if (event.key === "Escape") cancel();
              if (event.key === "Enter") { event.preventDefault(); take(field); }
            }} />
        </label>;
      })}
      <button type="button" aria-pressed={clip.content.reverse}
        onClick={() => submit({ field: "reverse", value: !clip.content.reverse }, origin())}>Reverse</button>
    </div>
    <dl className="playlist-audio-info">
      <div><dt>Length</dt><dd>{info.seconds}</dd><dd>{info.musicalLength}</dd></div>
      <div><dt>Source</dt><dd>{asset.sourceRate.toLocaleString()} Hz</dd><dd>{asset.sourceFrames.toLocaleString()} frames</dd></div>
      <div><dt>Original tempo</dt><dd>{info.originalTempo}</dd></div>
      <div><dt>Original key</dt><dd>{info.originalKey}</dd></div>
    </dl>
  </fieldset>;
}
