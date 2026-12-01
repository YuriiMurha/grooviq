import { useLayoutEffect, useState } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import { openMixerInsertMeter } from "../../mixer/mixerInsertMeter";
import { isProjectReplacementPending, onProjectReplaceFailed, onProjectReplacing } from "../../project/replacement";

const labels = {
  unavailable: "Live activity unavailable",
  idle: "Live insert idle",
  live: "Live insert signal",
};

type Activity = keyof typeof labels;

export function BitcrusherActivity({ target }: { target: MixerInsertTarget }) {
  const { generation, revision, track, insert } = target;
  const [activity, setActivity] = useState<Activity>("unavailable");

  useLayoutEffect(() => {
    let meter: ReturnType<typeof openMixerInsertMeter> | null = null;
    let timer: number | undefined;
    let shown: Activity = "unavailable";
    const show = (next: Activity) => {
      if (shown === next) return;
      shown = next;
      setActivity(next);
    };
    const suspend = () => {
      stop();
      show("unavailable");
    };

    function stop() {
      window.clearInterval(timer);
      const retired = meter;
      meter = null;
      void retired?.close();
    }

    const start = () => {
      if (meter || document.hidden || isProjectReplacementPending()) return;
      const reader = openMixerInsertMeter({ generation, revision, track, insert });
      meter = reader;

      function draw() {
        if (meter !== reader) return;
        const capture = reader.read();
        if (!capture) show("unavailable");
        else show(Math.max(...capture.before, ...capture.after) > 0 ? "live" : "idle");
      }

      const poll = () => { void reader.poll()?.then(draw); };
      poll();
      timer = window.setInterval(() => {
        draw();
        poll();
      }, 50);
    };

    const visibility = () => {
      if (document.hidden) suspend();
      else start();
    };
    const offReplacing = onProjectReplacing(suspend);
    const offFailed = onProjectReplaceFailed(start);
    document.addEventListener("visibilitychange", visibility);
    start();
    return () => {
      stop();
      offReplacing();
      offFailed();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [generation, revision, track, insert]);

  return <span className="bitcrusher-activity" role="status" data-active={activity === "live" || undefined}>{labels[activity]}</span>;
}
