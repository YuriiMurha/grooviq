import { useLayoutEffect, useState, type CSSProperties } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import type { MixerInsertMeterCapture } from "../../api/mixerMeter";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { MIXER_METER_POLL_MS } from "../../mixer/mixerMeterDriver";
import {
  isProjectReplacementPending, onProjectReplaceFailed, onProjectReplaced, onProjectReplacing,
} from "../../project/replacement";
import { SATURATION_PEAK_FLOOR_DBFS, saturationPeak } from "./saturationModel";

function PeakRow({ name, stereo }: { name: "Input" | "Output"; stereo?: readonly [number, number] }) {
  const peak = stereo && saturationPeak(stereo);
  const label = name === "Input" ? "Input peak" : "Effective output peak";
  return (
    <>
      <span aria-hidden="true">{name}</span>
      <div className={name === "Output" ? "saturation-peak-track saturation-peak-output" : "saturation-peak-track"}
        role={peak ? "meter" : "img"}
        aria-label={peak ? label : `${label} unavailable`}
        aria-valuemin={peak && SATURATION_PEAK_FLOOR_DBFS} aria-valuemax={peak && 0}
        aria-valuenow={peak?.db} aria-valuetext={peak && `${peak.text} dBFS`}>
        {peak && <span aria-hidden="true" style={{ "--peak-fill": peak.fill } as CSSProperties} />}
      </div>
      <span className="saturation-peak-value" aria-hidden="true">{peak?.text ?? "—"}</span>
    </>
  );
}

function PeakRows({ capture }: { capture: MixerInsertMeterCapture | null }) {
  return (
    <div className="saturation-peaks" role="group" aria-label="Live insert peaks">
      <div className="saturation-peaks-heading" aria-hidden="true">
        <strong>Live peaks</strong>
        {!capture && <span>Unavailable</span>}
      </div>
      <PeakRow name="Input" stereo={capture?.before} />
      <PeakRow name="Output" stereo={capture?.after} />
      <div className="saturation-peak-scale" aria-hidden="true"><span>−60</span><span>−30</span><span>0</span></div>
      <span className="saturation-peak-value" aria-hidden="true">dBFS</span>
    </div>
  );
}

function LivePeakRows({ target }: { target: MixerInsertTarget }) {
  const { generation, revision, track, insert } = target;
  const [capture, setCapture] = useState<MixerInsertMeterCapture | null>(null);

  useLayoutEffect(() => {
    let active: ReturnType<typeof openMixerInsertMeter> | null = null;
    let timer: number | undefined;
    let replaced = false;

    const stop = () => {
      window.clearInterval(timer);
      const reader = active;
      active = null;
      void reader?.close();
    };
    const suspend = () => {
      stop();
      setCapture(null);
    };
    const start = () => {
      if (active || replaced || document.hidden || isProjectReplacementPending()) return;
      const reader = openMixerInsertMeter({ generation, revision, track, insert });
      active = reader;
      const draw = () => {
        if (active === reader) setCapture(reader.read());
      };
      const tick = () => {
        draw();
        void reader.poll()?.then(draw);
      };
      tick();
      timer = window.setInterval(tick, MIXER_METER_POLL_MS);
    };

    const visibility = () => {
      if (document.hidden) suspend();
      else start();
    };
    const offReplacing = onProjectReplacing(suspend);
    const offReplaced = onProjectReplaced(() => {
      replaced = true;
      suspend();
    });
    const offFailed = onProjectReplaceFailed(start);
    document.addEventListener("visibilitychange", visibility);
    start();
    return () => {
      stop();
      offReplacing();
      offReplaced();
      offFailed();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [generation, revision, track, insert]);

  return <PeakRows capture={capture} />;
}

export function SaturationMeters({ target }: { target: MixerInsertTarget | null }) {
  if (!target) return <PeakRows capture={null} />;
  const { generation, revision, track, insert } = target;
  return <LivePeakRows key={`${generation}:${revision}:${track}:${insert}`} target={target} />;
}
