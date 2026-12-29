import { useCallback, useRef, type RefObject } from "react";
import { Popover } from "../kit/Popover";
import { Icon } from "../kit/icons";
import { SYSTEM_DEFAULT, type LogEntry, type Output } from "../audio";
import { AudioLog } from "../log/AudioLog";
import { MidiSettings } from "../midi/MidiSettings";
import type { ThemeApplication } from "../theme/apply";
import { themes, type ThemeId } from "../theme/preference";
import { kindWarns } from "./kind";
import { OutputIcon } from "./OutputIcon";

interface Props {
  anchor: RefObject<HTMLDivElement | null>;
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
export function OutputPopover({ anchor, outputs, chosen, guard, log, appearance, onTheme, onSelect, onGuard, onClose, tone, onTone }: Props) {
  const contents = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLSpanElement>(null);
  const observe = useCallback((panel: HTMLDivElement | null) => {
    if (!panel) return;
    const indicator = more.current!;
    const update = () => { indicator.hidden = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 1; };
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(contents.current!);
    panel.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); panel.removeEventListener("scroll", update); };
  }, []);

  const defaultName = outputs.find((o) => o.isDefault)?.name;
  const toneLabel = tone ? "Stop tone" : "Test tone";
  return (
    <Popover anchor={anchor} label="Settings" panel={observe} onClose={onClose}
      initialFocus={() => contents.current?.querySelector<HTMLInputElement>('input[name="output"]:checked') ?? null}>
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
    </Popover>
  );
}
