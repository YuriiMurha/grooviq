import { ListPicker } from "../../layout/ListPicker";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { CharacterDelayEditor } from "./CharacterDelayEditor";
import { CharacterDelayMeters } from "./CharacterDelayMeters";
import { CHARACTER_DELAY_PARAMS, readCharacterDelayBank } from "./characterDelayParams";

type Props = Readonly<{
  editor: MixerPanelInsertEditor;
  trackName: string;
  bpm: number;
  sampleRate: number;
}>;

const init = CHARACTER_DELAY_PARAMS.map(({ default: value }) => Math.fround(value));
const initOption = "Init";

export function MountedCharacterDelay({ editor, trackName, bpm, sampleRate }: Props) {
  const { close, detail } = editor;
  const checked = readCharacterDelayBank(detail);
  const bank = useInsertBank(editor, checked !== null);
  const shown = bank.shown;
  const params = checked && shown
    ? checked.map((value, index) => shown.index === index ? shown.value : value)
    : detail.params;
  const isInit = checked !== null && detail.preset === null && CHARACTER_DELAY_PARAMS.every(({ kind }, index) =>
    kind === "host" || Math.fround(checked[index]) === init[index],
  );
  const reset = () => {
    bank.cancel();
    if (!isInit) {
      void bank.submit(({ detail, setParams }) => setParams(CHARACTER_DELAY_PARAMS.map(({ kind }, index) =>
        kind === "host" ? detail.params[index] : init[index],
      )));
    }
  };
  const actions = checked && (
    <>
      <ListPicker label="Preset" options={[initOption, ...detail.factoryPresets].map(name => ({ id: name, name }))}
        value={isInit ? initOption : detail.preset} placeholder="Custom" disabled={bank.locked}
        reason="A mixer edit is pending."
        onCommit={(name) => {
          if (name === initOption) reset();
          else void bank.submit(({ applyPreset }) => applyPreset(name));
        }} />
      <button className="btn" type="button" aria-disabled={bank.locked || undefined} onClick={reset}>Reset</button>
    </>
  );
  const { generation, revision, track, insert } = detail;

  return (
    <div
      className="character-delay-mounted"
      onBlur={bank.cancel}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}
    >
      <CharacterDelayEditor
        detail={{ ...detail, params }} trackName={trackName} hostBpm={bpm} sampleRate={sampleRate}
        pending={bank.locked} actions={actions}
        meters={<CharacterDelayMeters key={`${generation}:${revision}:${track}:${insert}`} detail={detail} />}
        control={(index) => ({ begin: () => bank.begin(index), set: (value) => bank.set(index, value) })}
      />
      <div role="status" className="character-delay-write-state">
        {bank.writing ? "Updating insert…" : bank.refused ? "Change wasn’t applied." : null}
      </div>
    </div>
  );
}
