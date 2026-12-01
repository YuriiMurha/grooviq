import type { KeyboardEvent } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { useInsertBank } from "../insert-editor/useInsertBank";
import { MultibandCompressorEditor } from "./MultibandCompressorEditor";
import { checkedMultibandBank } from "./multibandModel";

type Props = {
  editor: MixerPanelInsertEditor;
  trackName: string;
  sampleRate: number;
};

export function MultibandInsertEditor({ editor, trackName, sampleRate }: Props) {
  const { detail, close } = editor;
  const { shown, begin, set, submit, cancel, locked } = useInsertBank(editor, checkedMultibandBank(detail.params) !== null);
  const params = shown
    ? detail.params.map((value, index) => shown.index === index ? shown.value : value)
    : detail.params;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  };

  return (
    <div onKeyDown={onKeyDown} onBlur={cancel}>
      <MultibandCompressorEditor
        trackName={trackName}
        sampleRate={sampleRate}
        params={params}
        preset={detail.preset}
        factoryPresets={detail.factoryPresets}
        pending={locked}
        actions={detail.active ? undefined : <span className="multiband-caption">Bypassed</span>}
        control={index => ({ begin: () => begin(index), set: value => set(index, value) })}
        cancelGesture={cancel}
        onApplyPreset={name => void submit(({ applyPreset }) => applyPreset(name))}
      />
    </div>
  );
}
