import { useEffect, useState, type CSSProperties } from "react";
import type { MixerInsertDetail } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { MIXER_METER_POLL_MS } from "../../mixer/mixerMeterDriver";

const floorDb = -60;

function Peak({ name, peak }: { name: string; peak?: readonly [number, number] }) {
  const db = peak ? Math.max(floorDb, 20 * Math.log10(Math.max(...peak))) : null;
  const level = db === null ? 0 : Math.min(1, (db - floorDb) / -floorDb);
  const levelText = db === null ? "—" : db === floorDb ? "≤−60" : db.toFixed(0);
  const label = name === "In" ? "Input peak" : "Output peak";
  return (
    <div className="character-delay-peak">
      <span>{name}</span>
      <div className="character-delay-peak-well"
        role={db === null ? "img" : "meter"} aria-label={db === null ? `${label} unavailable` : label}
        aria-valuemin={db === null ? undefined : floorDb} aria-valuemax={db === null ? undefined : 0}
        aria-valuenow={db === null ? undefined : Math.min(0, db)}
        aria-valuetext={db === null ? undefined : `${levelText} dB`}>
        <span aria-hidden="true" style={{ "--peak-level": level } as CSSProperties} />
      </div>
      <span aria-hidden="true">{levelText}</span>
    </div>
  );
}

export function CharacterDelayMeters({ detail }: { detail: MixerInsertDetail }) {
  const { generation, revision, track, insert, active } = detail;
  const [capture, setCapture] = useState<MixerInsertMeterCapture | null>(null);

  useEffect(() => {
    if (!active) return;
    const reader = openMixerInsertMeter({ generation, revision, track, insert });
    let mounted = true;
    const paint = () => {
      if (mounted) setCapture(reader.read());
    };
    const tick = () => {
      paint();
      void reader.poll()?.then(paint);
    };
    tick();
    const timer = window.setInterval(tick, MIXER_METER_POLL_MS);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      void reader.close();
    };
  }, [generation, revision, track, insert, active]);

  return (
    <div className="character-delay-peaks" role="group" aria-label="Insert peak meters">
      <Peak name="In" peak={active ? capture?.before : undefined} />
      <Peak name="Out" peak={active ? capture?.after : undefined} />
      <span className="character-delay-peak-unit" aria-hidden="true">dB</span>
    </div>
  );
}
