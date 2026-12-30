import { useEffect, useLayoutEffect, useRef } from "react";
import { moveTab } from "../kit/focus";
import { Icon } from "../kit/icons";
import { SYSTEM_DEFAULT, type LogEntry, type Output } from "../audio";
import { AudioLog } from "../log/AudioLog";
import { MidiSettings } from "../midi/MidiSettings";
import type { ThemeApplication } from "../theme/apply";
import { themes, type ThemeId } from "../theme/preference";
import { focusInto, returnFocus } from "./focus";
import { kindWarns } from "./kind";
import { OutputIcon } from "./OutputIcon";

interface Props {
  outputs: Output[];
  tone: boolean;
  onTone: () => void;
  /** The id chosen: `SYSTEM_DEFAULT` or a device's. */
  chosen: string;
  guard: boolean;
  log: LogEntry[];
  appearance: ThemeApplication;
  onTheme: (id: ThemeId) => void;
  onSelect: (id: string) => void;
  onGuard: (on: boolean) => void;
  onClose: () => void;
}

const themeNotices: Record<ThemeApplication["status"], string> = {
  applied: "",
  "session-only": "Your theme choice won’t be remembered.",
  unavailable: "That theme couldn’t be applied.",
};

/** Escape or a click outside closes Settings. Focus returns to its opener on close. */
export function OutputPopover({ outputs, chosen, guard, log, appearance, onTheme, onSelect, onGuard, onClose, tone, onTone }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const contents = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const panel = box.current!;
    const indicator = more.current!;
    const update = () => { indicator.hidden = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 1; };
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(contents.current!);
    panel.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); panel.removeEventListener("scroll", update); };
  }, []);

  useEffect(() => {
    const el = box.current;
    // The project menu and the output button both open Settings.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selected = el?.querySelector<HTMLInputElement>('input[name="output"]:checked');
    if (selected) selected.focus({ preventScroll: true });
    else if (el) focusInto(el);
    return () => {
      const active = document.activeElement;
      // On unmount the dialog is already gone, so focus has fallen back to the page body unless
      // something outside took it.
      const movedElsewhere = active !== null && active !== document.body && !el?.contains(active);
      const target = opener === document.body ? document.querySelector<HTMLElement>(".chip") : opener;
      returnFocus(target, movedElsewhere);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      // The chip toggles the popover itself.
      if (box.current && !box.current.contains(target) && !(target as Element).closest?.(".chip")) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [onClose]);

  const defaultName = outputs.find((o) => o.isDefault)?.name;
  const toneLabel = tone ? "Stop tone" : "Test tone";
  return (
    <div ref={box} className="popover" role="dialog" aria-label="Settings" tabIndex={-1} onKeyDown={e => moveTab(e.currentTarget, e, false)}>
      <div className="settings-title">
        <h2>Settings</h2>
        <span ref={more} hidden>More below <Icon name="chevron-down" size={10} /></span>
        <button type="button" className="btn" aria-label="Close Settings" title="Close Settings (Esc)" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div ref={contents}>
        <fieldset className="devices">
          <legend>Output</legend>
          <label className="device">
            <input
              type="radio"
              name="output"
              checked={chosen === SYSTEM_DEFAULT}
              onChange={() => onSelect(SYSTEM_DEFAULT)}
            />
            <span className="device-icon" aria-hidden>
              <OutputIcon kind="default" />
            </span>
            <span className="device-name">
              System default
              {defaultName && <span className="device-note"> ({defaultName})</span>}
            </span>
          </label>
          {outputs.map((o) => (
            <label key={o.id} className={`device${kindWarns(o.kind) ? " warn" : ""}`}>
              <input type="radio" name="output" checked={chosen === o.id} onChange={() => onSelect(o.id)} />
              <span className="device-icon" aria-hidden>
                <OutputIcon kind={o.kind} />
              </span>
              <span className="device-name">
                {o.name}
                {o.current && <span className="device-note"> · playing</span>}
              </span>
            </label>
          ))}
          <button type="button" className="tone" data-active={tone} title={toneLabel}
            data-hint={tone ? "Stop the test tone." : "Play a steady tone to check the selected output."} onClick={onTone}>
            {toneLabel}
          </button>
        </fieldset>
        <fieldset className="devices" role="radiogroup" aria-labelledby="appearance-heading">
          <legend id="appearance-heading">Appearance</legend>
          <div className="theme-options">
            {themes.map(({ id, name }) => (
              <label key={id} className="device">
                <input type="radio" name="theme" checked={appearance.theme === id} onChange={() => onTheme(id)} />
                {name}
              </label>
            ))}
          </div>
          <p className="theme-notice" role="status">{themeNotices[appearance.status]}</p>
        </fieldset>
        <MidiSettings />
        <label className="guard">
          <input type="checkbox" checked={guard} onChange={(e) => onGuard(e.target.checked)} />
          Stop playback if sound would move to speakers
        </label>
        <AudioLog entries={log} />
      </div>
    </div>
  );
}
