import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { LofiMotionPlot } from "./LofiMotionPlot";
import { NoiseBedSelector } from "./NoiseBedSelector";
import { checkedLofiBank, LOFI_INIT, LOFI_PARAMS, NOISE_INDEX, previewLofiBank } from "./lofiColourModel";
import "./lofiColourEditor.css";

type Props = {
  editor: MixerPanelInsertEditor;
  trackName: string;
  sampleRate: number;
};

const INIT = "Init";
const COLOUR_INDICES = [0, 2, 3, 4, 5, 6] as const;
const percent = (value: number) => `${Math.round(value * 100)}%`;

export function LofiColourEditor({ editor, trackName, sampleRate }: Props) {
  const { detail, close } = editor;
  const checked = checkedLofiBank(detail.params);
  const { shown, begin, set, submit, cancel, locked } = useInsertBank(editor, checked !== null);
  const bank = checked && previewLofiBank(checked, shown);
  const isInit = (detail.preset === null || detail.preset === INIT) && LOFI_INIT.every((value, index) => checked?.[index] === value);
  const apply = (name: string) => {
    cancel();
    if (name !== INIT || !isInit) void submit(({ applyPreset }) => applyPreset(name));
  };
  const knob = (index: number) => {
    if (!bank) return null;
    const { id, label, range, hint } = LOFI_PARAMS[index];
    return <Knob key={id} id={id} label={label} name={label} param={range} value={bank[index]} size={40}
      control={{ begin: () => begin(index), set: (value) => set(index, value) }}
      disabled={locked} format={percent} does={hint} />;
  };
  return (
    <div className="lofi-editor" onBlur={cancel} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
    }}>
      <InsertEditorShell title="Lo-fi Colour" trackName={trackName}
        actions={bank && (
          <>
            <ListPicker label="Factory preset" value={isInit ? INIT : detail.preset} placeholder="Custom"
              options={[INIT, ...detail.factoryPresets.filter(name => name !== INIT)].map(name => ({ id: name, name }))}
              disabled={locked} onCommit={apply} />
            <button type="button" className="btn lofi-reset" aria-disabled={locked || isInit || undefined}
              onClick={() => { if (!locked) apply(INIT); }}>Reset</button>
          </>
        )}
        display={bank && (
          <InsertEditorSection title="Motion and bed" className="lofi-motion">
            <LofiMotionPlot bank={bank} target={locked || !detail.active ? null : detail}
              sampleRate={sampleRate} active={detail.active} />
          </InsertEditorSection>
        )}
      >
        {bank ? (
          <>
            <InsertEditorSection title="Colour chain" className="lofi-chain">
              <div className="lofi-amounts">{COLOUR_INDICES.map(knob)}</div>
            </InsertEditorSection>
            <InsertEditorSection title="Noise bed" className="lofi-noise">
              <NoiseBedSelector value={bank[NOISE_INDEX]} locked={locked} onSelect={value => set(NOISE_INDEX, value)} />
              <div className="lofi-noise-amount">{knob(1)}</div>
            </InsertEditorSection>
          </>
        ) : <p className="lofi-unavailable" role="status">Lo-fi Colour parameters unavailable.</p>}
      </InsertEditorShell>
    </div>
  );
}
