import { useFindBindings } from "../find/bindings";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { SYNTH_PRESETS } from "../api/notes";
import { RackMenu } from "./RackMenu";

interface Props {
  onSample: () => void;
  onSynth: (preset: string) => void;
}

/** "+ Add channel": a sample from a file, or the basic synth with one of its presets. */
export function AddChannelMenu({ onSample, onSynth }: Props) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef(0);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!open) return;
    items.current[first.current]?.focus();
    first.current = 0;
    const onPointer = (e: PointerEvent) => {
      if (anchor.current && !anchor.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };
  const choose = (fn: () => void) => {
    close(true);
    fn();
  };

  const place = () => trigger.current;
  useFindBindings({
    add: { run: () => setOpen(true), anchor: place },
    synth: { run: () => { setOpen(true); first.current = 1; }, anchor: place },
    sample: { run: () => choose(onSample), anchor: place },
    ...Object.fromEntries(SYNTH_PRESETS.map(preset => ["synth:" + preset, {
      run: () => choose(() => onSynth(preset)), anchor: place,
    }])),
  });
  const count = 1 + SYNTH_PRESETS.length;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close(true);
      return;
    }
    const i = items.current.findIndex((el) => el === document.activeElement);
    const go = (n: number) => {
      e.preventDefault();
      items.current[(n + count) % count]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i <= 0 ? count - 1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(count - 1);
    else if (e.key === "Tab") close(false);
  };

  return (
    <div ref={anchor} className="add-anchor">
      <button
        ref={trigger}
        type="button"
        className="add-channel"
        aria-haspopup="menu"
        aria-expanded={open}
        data-hint="Adds a channel: a sound file, or the basic synth with one of its presets."
        onClick={() => setOpen(!open)}
      >
        + Add channel
      </button>
      {open && (
        <RackMenu kind="add" anchor={trigger} label="Add channel" onKeyDown={onKeyDown}>
          <button
            ref={(el) => {
              items.current[0] = el;
            }}
            type="button"
            role="menuitem"
            className="menu-item"
            data-hint="Adds a channel for each sound file you choose: WAV, AIFF, FLAC, MP3 or Ogg."
            onClick={() => choose(onSample)}
          >
            Sample…
          </button>
          <div role="group" aria-label="Basic synth" className="menu-group">
            <span className="menu-label" aria-hidden>
              Basic synth
            </span>
            {SYNTH_PRESETS.map((preset, i) => (
              <button
                key={preset}
                ref={(el) => {
                  items.current[i + 1] = el;
                }}
                type="button"
                role="menuitem"
                className="menu-item"
                data-hint={`Adds the basic synth with its ${preset} preset.`}
                onClick={() => choose(() => onSynth(preset))}
              >
                {preset}
              </button>
            ))}
          </div>
        </RackMenu>
      )}
    </div>
  );
}
