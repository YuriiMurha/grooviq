// Vite development fixture. The synthetic host updates controlled props and never opens audio.
import "@fontsource-variable/manrope";
import "../../theme/styles";
import "../../app.css";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MixerInsertDetail } from "../../api/mixer";
import { initializeTheme } from "../../theme/bootstrap";
import { FattenerEditor } from "./FattenerEditor";
import type { FattenerBank } from "./fattenerModel";

// Mirror the offline contract in tests/fixtures/effect-presets.json.
const presets = new Map<string, FattenerBank>([
  ["Soft Body", [0.25, -0.3]],
  ["Drum Weight", [0.6, -0.6]],
  ["Bright Edge", [0.7, 0.65]],
  ["Dense Centre", [1, 0]],
]);

export function Fixture() {
  const [held, setHeld] = useState(false);
  const [writes, setWrites] = useState(0);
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

  function write(changes: Partial<Pick<MixerInsertDetail, "active" | "params" | "preset">>) {
    if (held) throw new Error("Write while the fixture host is pending");
    setWrites((count) => count + 1);
    setDetail((current) => ({ ...current, ...changes, revision: current.revision + 1 }));
  }

  return (
    <main className="fixture">
      <FattenerEditor
        trackName="Bass"
        detail={detail}
        pending={held}
        sampleRate={48000}
        onCommitBank={(params) => write({ params, preset: null })}
        onApplyPreset={(preset) => {
          const params = presets.get(preset);
          if (params) write({ params, preset });
        }}
        onActiveChange={(active) => write({ active })}
      />
      <div className="fixture-tools">
        <button type="button" aria-pressed={held} onClick={() => setHeld(!held)}>Hold host</button>
        <button type="button" onClick={() => setDetail((current) => ({ ...current, revision: current.revision + 1 }))}>Advance revision</button>
        <output aria-label="Host writes">{writes}</output>
      </div>
    </main>
  );
}

initializeTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
