import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { Knob } from "../controls/Knob";
import { InsertEditorSection, InsertEditorShell } from "../insert-editor/InsertEditorShell";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { BitcrusherActivity } from "./BitcrusherActivity";
import { BitcrusherPlot } from "./BitcrusherPlot";
import {
  BITCRUSHER_INIT, BITCRUSHER_PARAMS, bitcrusherSampleRate, checkedBitcrusherBank, previewBitcrusherBank,
} from "./bitcrusherModel";
import "./bitcrusherEditor.css";

type Props = {
  editor: MixerPanelInsertEditor;
  trackName: string;
  sampleRate: number;
};

const INIT = "Init";
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function BitcrusherEditor({ editor, trackName, sampleRate }: Props) {
  const { close, detail } = editor;
  const { generation, revision, track, insert, active } = detail;
  const checked = checkedBitcrusherBank(detail.params);
  const { shown, begin, set, submit, cancel, locked } = useInsertBank(editor, checked !== null);
  const bank = checked && previewBitcrusherBank(checked, shown);
  const isInit = (detail.preset === null || detail.preset === INIT)
    && BITCRUSHER_INIT.every((value, index) => checked?.[index] === value);
  const apply = (name: string) => {
    cancel();
    if (name !== INIT || !isInit) void submit(({ applyPreset }) => applyPreset(name));
  };
  const knob = (index: number) => {
    if (!checked || !bank) return null;
    const { id, label, range, hint, unit } = BITCRUSHER_PARAMS[index];
    // Native readback can use the shortest decimal for the same f32.
    const stored = Math.fround(checked[index]);
    return <Knob key={id} id={id} label={label} name={label} param={range} value={bank[index]}
      size={40} disabled={locked} does={hint}
      format={value => unit === "%" ? `${Math.round(value * 100)}%` : `${number.format(value)} ${unit}`}
      control={{
        begin: () => {
          const gesture = begin(index);
          return {
            ...gesture,
            commit: value => {
              const next = Math.fround(value);
              if (next === stored) gesture.cancel();
              else gesture.commit(next);
            },
          };
        },
        set: value => {
          const next = Math.fround(value);
          if (next === stored) cancel();
          else set(index, next);
        },
      }} />;
  };

  return (
    <div className="bitcrusher-editor" onBlur={cancel} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
    }}>
      <InsertEditorShell title="Bitcrusher" trackName={trackName}
        actions={bank && (
          <>
            <ListPicker label="Factory preset" value={isInit ? INIT : detail.preset} placeholder="Custom"
              options={[INIT, ...detail.factoryPresets.filter(name => name !== INIT)].map(name => ({ id: name, name }))}
              disabled={locked} onCommit={apply} />
            <button type="button" className="btn bitcrusher-reset" aria-disabled={locked || isInit || undefined}
              onClick={() => { if (!locked) apply(INIT); }}>Reset</button>
          </>
        )}
        display={bank && (
          <InsertEditorSection title="Stepped output" className="bitcrusher-scope">
            <BitcrusherPlot bank={bank} sampleRate={bitcrusherSampleRate(sampleRate)} active={active} />
            {active && !locked
              ? <BitcrusherActivity key={`${generation}:${revision}:${track}:${insert}`} target={detail} />
              : <span className="bitcrusher-activity" role="status">{active ? "Live activity unavailable" : "Insert bypassed"}</span>}
          </InsertEditorSection>
        )}
      >
        {bank ? (
          <>
            <InsertEditorSection title="Reduction" className="bitcrusher-reduction">
              <div className="bitcrusher-knobs">{[0, 1, 5].map(knob)}</div>
            </InsertEditorSection>
            <InsertEditorSection title="Shaping" className="bitcrusher-shaping">
              <div className="bitcrusher-knobs">{[2, 3, 4].map(knob)}</div>
            </InsertEditorSection>
          </>
        ) : <p className="bitcrusher-unavailable" role="status">Bitcrusher parameters unavailable.</p>}
      </InsertEditorShell>
    </div>
  );
}
