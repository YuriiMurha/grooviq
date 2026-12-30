import { useLayoutEffect, useRef, useState } from "react";
import { ListPicker } from "../layout/ListPicker";
import { Icon } from "../kit/icons";
import { useFindBindings } from "../find/bindings";
import { transportItems, transportResult } from "../find/commands";
import { Menu, type MenuEntry } from "../kit/Menu";
import { modeDisabled } from "../patterns/playbackMode";
import type { PatternPicker } from "../patterns/usePatterns";

const modes = transportItems.filter(item => item.action === "pattern" || item.action === "song")
  .map(item => ({ id: item.action, name: item.label }));
type Option = typeof transportItems[number]["action"];

export function PatternModeControls({ picker }: { picker: PatternPicker }) {
  const reason = modeDisabled(picker);
  return <div className="pattern-mode-controls" data-hint="Play the selected pattern or the whole song.">
    <ListPicker label="Playback mode" options={modes} value={picker.mode} placeholder={picker.modeLoading ? "Loading…" : "Unknown"}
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

/** Move focus to Play if resizing the window hides the current control. */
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
  const reason = modeDisabled(picker);
  const items: MenuEntry<Option>[] = transportItems.map(item => {
    const action = item.action;
    return action === "pattern" || action === "song"
      ? { ...item, disabled: !!reason, checked: { kind: "radio", value: picker.mode === action } }
      : { ...item, checked: { kind: "checkbox", value: action === "metronome" ? metronome : keyboard } };
  });
  const choose = (action: Option) => {
    if (action === "pattern" || action === "song") {
      if (action !== picker.mode) void picker.changeMode(action);
    } else if (action === "metronome") onMetronome();
    else onKeyboard();
  };
  useFindBindings(Object.fromEntries(items.map(({ action, label, checked }) => [action, {
    run: () => choose(action), ...transportResult(label, checked, reason),
    place: small ? "Top bar, Transport options" : "Top bar",
    anchor: () => document.querySelector<HTMLElement>(small ? ".transport-more" : checked?.kind === "radio"
      ? ".pattern-mode-controls button" : `.transport-buttons [aria-label="${label}"]`),
  }])));
  return <div ref={box} className="transport-options" hidden={!small}>
    {small && <Menu label="Transport options" triggerClass="btn transport-more" title="Transport options"
      hint="Change playback mode, metronome or typing keyboard." onError={onError}
      items={items} onAction={choose}>
      <Icon name="ellipsis" /><span className="visually-hidden">Transport options</span>
    </Menu>}
  </div>;
}
