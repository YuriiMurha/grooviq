import { useLayoutEffect, useRef, useState } from "react";
import { ListPicker } from "../layout/ListPicker";
import { Icon } from "../kit/icons";
import { Menu } from "../kit/Menu";
import type { PatternPicker } from "../patterns/usePatterns";

const modes = [{ id: "pattern", name: "Pattern" }, { id: "song", name: "Song" }];

function modeDisabled(picker: PatternPicker) {
  if (picker.modePending) return "Wait for the playback mode to finish changing.";
  if (picker.state.pending) return "Wait for the pattern edit to finish.";
  if (picker.mode === null) return "Playback mode is loading.";
}

export function PatternModeControls({ picker }: { picker: PatternPicker }) {
  const reason = modeDisabled(picker);
  return <div className="pattern-mode-controls" data-hint="Play the selected pattern or the whole song.">
    <ListPicker label="Playback mode" options={modes} value={picker.mode} placeholder="Loading…"
      disabled={!!reason} reason={reason}
      onCommit={id => { if (id === "pattern" || id === "song") void picker.changeMode(id); }} />
  </div>;
}

type Props = {
  picker: PatternPicker;
  metronome: boolean;
  keyboard: boolean;
  onMetronome: () => void;
  onKeyboard: () => void;
  onError: (message: string) => void;
};

const compact = "(max-width: 889px)";

/** Remove the menu as well as its trigger on resize. Keep the keyboard in the
 * transport when the control that had focus has moved into or out of More. */
export function TransportMenu({ picker, metronome, keyboard, onMetronome, onKeyboard, onError }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [small, setSmall] = useState(() => window.matchMedia?.(compact).matches ?? false);
  useLayoutEffect(() => {
    const media = window.matchMedia?.(compact);
    if (!media) return;
    const resize = () => {
      const active = document.activeElement;
      const toolbar = box.current?.closest(".toolbar");
      if (box.current?.contains(active) || active?.closest(".pattern-mode-controls, .transport-buttons .toggle-btn")) {
        toolbar?.querySelector<HTMLButtonElement>(".transport-btn.play")?.focus({ preventScroll: true });
      }
      setSmall(media.matches);
    };
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const next = picker.mode === "song" ? "pattern" : "song";
  return <div ref={box} className="transport-options" hidden={!small}>
    {small && <Menu label="Transport options" triggerClass="btn transport-more" title="Transport options"
      hint="Change playback mode, metronome or typing keyboard." onError={onError}
      items={[
        { action: "mode", icon: "music-2", label: next === "song" ? "Play song" : "Play pattern", disabled: !!modeDisabled(picker) },
        { action: "metronome", icon: "metronome", label: metronome ? "Turn metronome off" : "Turn metronome on" },
        { action: "keyboard", icon: "keyboard", label: keyboard ? "Turn typing keyboard off" : "Turn typing keyboard on" },
      ]}
      onAction={action => {
        if (action === "mode") void picker.changeMode(next);
        else if (action === "metronome") onMetronome();
        else onKeyboard();
      }}>
      <Icon name="ellipsis" /><span className="visually-hidden">Transport options</span>
    </Menu>}
  </div>;
}
