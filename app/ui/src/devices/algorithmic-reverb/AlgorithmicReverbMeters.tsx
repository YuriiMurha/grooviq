import { useEffect, useState, type CSSProperties } from "react";
import type { MixerInsertDetail } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { MIXER_METER_POLL_MS } from "../../mixer/mixerMeterDriver";

const FLOOR_DB = -60;

function Peak({ name, label, peak }: { name: string; label: string; peak?: readonly [number, number] }) {
  const db = peak ? Math.max(FLOOR_DB, 20 * Math.log10(Math.max(...peak))) : null;
  const level = db === null ? 0 : Math.min(1, (db - FLOOR_DB) / -FLOOR_DB);
  const text = db === null ? "—" : db === FLOOR_DB ? "≤−60" : db.toFixed(0);

  return (
    <div className="algorithmic-reverb-peak">
      <span aria-hidden="true">{name}</span>
      <div className="algorithmic-reverb-peak-well"
        role={db === null ? "img" : "meter"} aria-label={db === null ? `${label} unavailable` : label}
        aria-valuemin={db === null ? undefined : FLOOR_DB} aria-valuemax={db === null ? undefined : 0}
        aria-valuenow={db === null ? undefined : Math.min(0, db)}
        aria-valuetext={db === null ? undefined : `${text} dB`}>
        <span aria-hidden="true" style={{ "--peak-level": level } as CSSProperties} />
      </div>
      <span aria-hidden="true">{text}</span>
    </div>
  );
}

export function AlgorithmicReverbMeters({ detail }: { detail: MixerInsertDetail }) {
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
    <div className="algorithmic-reverb-peaks" role="group" aria-label="Insert peak meters">
      <span className="algorithmic-reverb-peak-heading" aria-hidden="true">Peak dB</span>
      <Peak name="In" label="Input peak" peak={capture?.before} />
      <Peak name="Out" label="Output peak" peak={capture?.after} />
    </div>
  );
}
