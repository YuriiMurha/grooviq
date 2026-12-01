// Silent Vite fixture with a controlled bank and no audio or IPC.
import "@fontsource-variable/manrope";
import "../../theme/styles";
import "../../app.css";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";
import { initializeTheme } from "../../theme/bootstrap";
import { useLatest } from "../controls/gesture";
import { ParamGestures } from "../paramGestures";
import { MultibandCompressorEditor } from "./MultibandCompressorEditor";
import { MULTIBAND_PARAMS, checkedMultibandBank } from "./multibandModel";

const presets = new Map(Object.entries(effectPresets.ott));
const factoryPresets = [...presets.keys()];

export function Fixture() {
  const [params, setParams] = useState<readonly number[]>(() => MULTIBAND_PARAMS.map(({ range }) => range.default));
  const [preview, setPreview] = useState<Readonly<Record<string, number>>>({});
  const [preset, setPreset] = useState<string | null>(null);
  const [writes, setWrites] = useState(0);
  const [held, setHeld] = useState(false);
  const stored = useLatest(params);
  const suspended = useLatest(held);
  const [gestures] = useState(() => new ParamGestures({
    stored: id => stored.current[Number(id)],
    live: () => {},
    dropLive: () => {},
    restore: () => {},
    edit: (id, value) => {
      const next = stored.current.map((current, index) => index === Number(id) ? value : current);
      if (!checkedMultibandBank(next)) throw new Error("Invalid fixture bank");
      setParams(next);
      setPreset(null);
      setWrites(count => count + 1);
      return Promise.resolve(true);
    },
    shown: setPreview,
  }, () => suspended.current));

  return (
    <main className="multiband-fixture" onKeyDownCapture={event => {
      if (event.key === "Escape" && gestures.hasActiveChanges()) {
        event.stopPropagation();
        gestures.cancelAll();
      }
    }}>
      <MultibandCompressorEditor trackName="Drum bus" sampleRate={48000}
        params={params.map((value, index) => preview[index] ?? value)}
        preset={preset} factoryPresets={factoryPresets} pending={held}
        meters={<aside aria-label="Host I/O meters">In / Out</aside>}
        control={index => ({
          begin: () => gestures.begin(String(index)),
          set: value => gestures.set(String(index), value),
        })}
        cancelGesture={() => gestures.cancelAll()}
        onApplyPreset={name => {
          const values = presets.get(name);
          if (!values || !checkedMultibandBank(values)) throw new Error("Invalid fixture preset");
          gestures.cancelAll();
          setPreset(name);
          setParams(values);
          setWrites(count => count + 1);
        }}
      />
      <div className="multiband-fixture-tools">
        <button type="button" aria-pressed={held} onClick={() => {
          gestures.cancelAll();
          setHeld(!held);
        }}>Hold host</button>
        <button type="button" onClick={() => {
          gestures.cancelAll();
          setParams([0.5]);
        }}>Malformed bank</button>
        <output aria-label="Host writes" data-bank={JSON.stringify(params)}>{writes}</output>
      </div>
    </main>
  );
}

initializeTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
