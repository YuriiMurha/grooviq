import { useFindBindings } from "../find/bindings";
import { useRef } from "react";
import { SYNTH_PRESETS } from "../api/notes";
import { Menu, type MenuEntry } from "../kit/Menu";

const items: MenuEntry<string>[] = [
  { action: "sample", label: "Sample…", icon: "folder-open",
    hint: "Adds a channel for each sound file you choose: WAV, AIFF, FLAC, MP3 or Ogg." },
  ...SYNTH_PRESETS.map((preset, i) => ({
    action: preset, label: preset, icon: "piano" as const, group: i === 0 ? "Basic synth" : undefined,
    hint: `Adds the basic synth with its ${preset} preset.`,
  })),
];

interface Props {
  onSample: () => void;
  onSynth: (preset: string) => void;
  onError: (message: string) => void;
}

export function AddChannelMenu({ onSample, onSynth, onError }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const open = useRef<(button: HTMLButtonElement, index: number) => void>(null);
  const anchor = () => trigger.current;
  const show = (index: number) => {
    if (!trigger.current) return;
    trigger.current.focus({ preventScroll: true });
    open.current?.(trigger.current, index);
  };
  const choose = (action: string) => {
    trigger.current?.focus({ preventScroll: true });
    if (action === "sample") onSample();
    else onSynth(action);
  };
  useFindBindings({
    add: { run: () => show(0), anchor },
    synth: { run: () => show(1), anchor },
    sample: { run: () => choose("sample"), anchor },
    ...Object.fromEntries(SYNTH_PRESETS.map(preset => ["synth:" + preset, { run: () => choose(preset), anchor }])),
  });
  return (
    <Menu triggerRef={trigger} openRef={open} label="Add channel" triggerClass="add-channel" sideFallback
      hint="Adds a channel: a sound file, or the basic synth with one of its presets."
      items={items} onAction={choose} onError={onError}>
      + Add channel
    </Menu>
  );
}
