import { useId } from "react";
import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { Segmented } from "../controls/Segmented";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { ShimmerReverbDisplay } from "./ShimmerReverbDisplay";
import { ShimmerReverbMeters } from "./ShimmerReverbMeters";
import { pitchMode } from "./shimmerReverbModel";
import { isShimmerInit, readShimmerReverbBank, SHIMMER_INIT, SHIMMER_REVERB_PARAMS } from "./shimmerReverbParams";
import "./shimmerReverb.css";

const INIT_OPTION = "Init";
const [MIX, DECAY, PITCH, FEEDBACK, DIFFUSION, MODULATION] = [0, 1, 2, 3, 4, 5] as const;
type KnobSlot = typeof MIX | typeof DECAY | typeof FEEDBACK | typeof DIFFUSION | typeof MODULATION;

export function MountedShimmerReverb({ editor, trackName }: Readonly<{
  editor: MixerPanelInsertEditor;
  trackName: string;
}>) {
  const { close, detail } = editor;
  const { generation, revision, track, insert, preset, factoryPresets, active } = detail;
  const blendId = useId();
  const checked = readShimmerReverbBank(detail);
  const bank = useInsertBank(editor, checked !== null);
  const shown = bank.shown;
  const values = checked && shown ? checked.map((value, index) => index === shown.index ? shown.value : value) : checked;
  const isInit = checked !== null && isShimmerInit(checked);
  const reset = () => {
    bank.cancel();
    if (!isInit) void bank.submit(({ setParams }) => setParams([...SHIMMER_INIT]));
  };

  const mode = values && pitchMode(values[PITCH]);
  const pitch = SHIMMER_REVERB_PARAMS[PITCH];
  const knobs = (slots: readonly KnobSlot[]) => values && (
    <div className="shimmer-reverb-knobs">
      {slots.map(index => {
        const param = SHIMMER_REVERB_PARAMS[index];
        return (
          <Knob key={param.id} id={param.id} param={param} value={values[index]}
            label={param.label} name={param.label} does={param.does} size={40} disabled={bank.locked}
            format={value => param.unit === "%" ? `${Math.round(value * 100)}%` : `${Number(value.toFixed(2))} s`}
            control={{ begin: () => bank.begin(index), set: (value) => bank.set(index, value) }} />
        );
      })}
    </div>
  );

  return (
    <div className="shimmer-reverb" onBlur={bank.cancel}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}>
      <InsertEditorShell title="Shimmer Reverb" trackName={trackName}
        actions={checked && (
          <>
            <ListPicker label="Preset" options={[...new Set([INIT_OPTION, ...factoryPresets])].map(name => ({ id: name, name }))}
              value={isInit ? INIT_OPTION : preset} placeholder="Custom" disabled={bank.locked}
              reason="A mixer edit is pending."
              onCommit={(name) => {
                if (name === INIT_OPTION) reset();
                else void bank.submit(({ applyPreset }) => applyPreset(name));
              }} />
            <button type="button" className="btn" aria-disabled={bank.locked || undefined} onClick={reset}>Reset</button>
          </>
        )}
        display={<ShimmerReverbDisplay bank={values} active={active}
          pitchSummary={mode?.summary} pitchSummaryId={blendId} />}
        meters={<ShimmerReverbMeters key={`${generation}:${revision}:${track}:${insert}:${active}`} detail={detail} />}>
        {mode && (
          <>
            <InsertEditorSection title="Pitch & tail" className="shimmer-reverb-pitch">
              <Segmented id={pitch.id} name={pitch.label} options={mode.options} min={pitch.min} value={mode.selected}
                does={pitch.does} disabled={bank.locked} describedBy={mode.summary.length > 1 ? blendId : undefined}
                onChange={(option) => {
                  const value = mode.values[option];
                  if (typeof value === "number") bank.set(PITCH, value);
                }} />
              {knobs([FEEDBACK, DECAY])}
            </InsertEditorSection>
            <InsertEditorSection title="Space" className="shimmer-reverb-space">{knobs([DIFFUSION, MODULATION])}</InsertEditorSection>
            <InsertEditorSection title="Output" className="shimmer-reverb-output">{knobs([MIX])}</InsertEditorSection>
          </>
        )}
      </InsertEditorShell>
      <div role="status" className="shimmer-reverb-write-state">
        {bank.writing ? "Updating insert…" : bank.refused ? "Change wasn’t applied." : null}
      </div>
    </div>
  );
}
