// Vite development fixture. The synthetic host updates controlled props and never opens audio.
import "@fontsource-variable/manrope";
import "../../theme/styles";
import "../../app.css";
import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MixerInsertDetail } from "../../api/mixer";
import { initializeTheme } from "../../theme/bootstrap";
import { FattenerEditor } from "./FattenerEditor";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";

const presets = new Map(Object.entries(effectPresets.fattener));
type Changes = Partial<Pick<MixerInsertDetail, "active" | "params" | "preset">>;

export function Fixture() {
  const [held, setHeld] = useState(false);
  const [writes, setWrites] = useState(0);
  const [holdReadback, setHoldReadback] = useState(false);
  const [reading, setReading] = useState(false);
  const finishWrite = useRef<((accepted: boolean) => void) | null>(null);
  const [detail, setDetail] = useState<MixerInsertDetail>({
    generation: 1,
    revision: 1,
    track: 1,
    insert: 1,
    effectId: "fattener",
    active: true,
    params: [0, 0],
    preset: null,
    factoryPresets: [...presets.keys()],
  });

  function write(changes: Changes): Promise<boolean> {
    if (held || finishWrite.current) throw new Error("Write while the fixture host is pending");
    setWrites((count) => count + 1);
    const apply = () => setDetail((current) => ({ ...current, ...changes, revision: current.revision + 1 }));
    if (!holdReadback) {
      apply();
      return Promise.resolve(true);
    }
    setReading(true);
    return new Promise((resolve) => {
      finishWrite.current = (accepted) => {
        finishWrite.current = null;
        if (accepted) apply();
        setReading(false);
        resolve(accepted);
      };
    });
  }

  return (
    <main className="fixture">
      <FattenerEditor
        trackName="Bass"
        sampleRate={48000}
        editor={{
          detail,
          pending: held || reading,
          setParams: (params) => write({ params, preset: null }),
          applyPreset: (preset) => {
            const params = presets.get(preset);
            return params ? write({ params, preset }) : Promise.resolve(false);
          },
          close: () => {},
        }}
        onActiveChange={(active) => write({ active })}
      />
      <div className="fixture-tools">
        <button type="button" aria-pressed={held} onClick={() => setHeld(!held)}>Hold host</button>
        <button type="button" onClick={() => setDetail((current) => ({ ...current, revision: current.revision + 1 }))}>Advance revision</button>
        <button type="button" aria-pressed={holdReadback} onClick={() => setHoldReadback(!holdReadback)}>Hold readback</button>
        <button type="button" disabled={!reading} onClick={() => finishWrite.current?.(true)}>Accept write</button>
        <button type="button" disabled={!reading} onClick={() => finishWrite.current?.(false)}>Refuse write</button>
        <output aria-label="Host writes">{writes}</output>
      </div>
    </main>
  );
}

initializeTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
