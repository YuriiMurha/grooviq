import { useId } from "react";
import type { MixerInsertDetail } from "../../api/mixer";
import { echoTimeline, feedbackTone } from "./characterDelayModel";
import { readCharacterDelayBank } from "./characterDelayParams";
import "./characterDelayDisplay.css";

type Props = Readonly<{
  detail: Pick<MixerInsertDetail, "effectId" | "active" | "params"> | null;
  hostBpm?: number | null;
  sampleRate?: number;
}>;

type Tick = Readonly<{ x: number; label: string; density?: "wide" | "compact" | "interior" | "high-end" }>;

const formatMs = (ms: number) => ms >= 1000 ? `${Number((ms / 1000).toFixed(2))} s` : `${Number(ms.toFixed(2))} ms`;
const formatHz = (hz: number) => hz >= 1000 ? `${Number((hz / 1000).toFixed(2))} kHz` : `${hz} Hz`;

function Axis({ ticks }: { ticks: readonly Tick[] }) {
  return (
    <div className="character-delay__axis" aria-hidden="true">
      {ticks.map(({ x, label, density }) => (
        <span
          key={label}
          data-align={x === 0 ? "start" : x === 100 ? "end" : undefined}
          data-density={density}
          style={{ left: `${x}%` }}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

const timelineMessages = {
  "waiting-for-tempo": "Waiting for song tempo",
  dry: "Mix at 0%",
  bypassed: "Bypassed",
} as const;

function Timeline({ timeline }: { timeline: ReturnType<typeof echoTimeline> }) {
  const { echoes, pingPong, repeatMs, status, windowMs } = timeline;
  const ticks: Tick[] = windowMs === null ? [] : [0, 25, 50, 75, 100].map((x) => ({
    x,
    label: formatMs(x / 100 * windowMs),
    density: x % 50 === 0 ? undefined : "interior",
  }));
  const description = pingPong ? "Repeats alternate left and right, starting on the left" : "Repeats use both stereo channels";

  return (
    <>
      <div className="character-delay__timeline">
        <svg viewBox="0 0 100 80" preserveAspectRatio="none" role="img" aria-label={
          status === "echoes" && repeatMs !== null
            ? `Nominal echo timing and decay, ${formatMs(repeatMs)} per repeat. ${description}.`
            : "Echo timing and decay"
        }>
          {ticks.map(({ x }) => (
            <line key={x} className="character-delay__grid" x1={x} x2={x} y1={0} y2={79} />
          ))}
          <line className="character-delay__grid" x1={0} x2={100} y1={79} y2={79} />
          {windowMs !== null && echoes.map(({ ms, channel, gain }) => {
            const x = 100 * ms / windowMs;
            const top = 79 - 73 * gain;
            return (
              <line
                key={ms}
                className="character-delay__echo"
                data-channel={channel}
                x1={x}
                x2={x}
                y1={top}
                y2={79}
                opacity={Math.min(1, gain * 73)}
              />
            );
          })}
        </svg>
        {status !== "echoes" && <span className="character-delay__state">{timelineMessages[status]}</span>}
      </div>
      <Axis ticks={ticks} />
    </>
  );
}

function Tone({ tone }: { tone: ReturnType<typeof feedbackTone> }) {
  const { lowCutHz, highCutHz, minHz, maxHz, sampleRate, points } = tone;
  const position = (hz: number) => 100 * Math.log(hz / minHz) / Math.log(maxHz / minHz);
  const ticks: Tick[] = [
    { x: 0, label: "20 Hz" },
    { x: position(100), label: "100 Hz", density: "wide" },
    { x: position(200), label: "200 Hz", density: "compact" },
    { x: position(500), label: "500 Hz", density: "wide" },
    { x: position(2000), label: "2 kHz" },
    ...(maxHz === 20000 ? [{ x: position(10000), label: "10 kHz", density: "high-end" as const }] : []),
    { x: 100, label: formatHz(maxHz) },
  ];
  // Keep the -36 dB floor at the fill baseline.
  const path = points.map(({ x, db }, i) => {
    const y = 60 - 54 * Math.max(0, (36 + db) / 36);
    return `${i ? "L" : "M"}${(x * 100).toFixed(3)} ${y.toFixed(2)}`;
  }).join("");

  return (
    <>
      <svg className="character-delay__tone" viewBox="0 0 100 60" preserveAspectRatio="none" role="img" aria-label={
        `Estimated wet filter response at ${formatHz(sampleRate)} sample rate. Low cut ${formatHz(lowCutHz)}, high cut ${formatHz(highCutHz)}.`
      }>
        {ticks.map(({ x, density }) => (
          <line key={x} className="character-delay__grid" data-density={density} x1={x} x2={x} y1={0} y2={60} />
        ))}
        <path className="character-delay__tone-fill" d={`${path}V60H0Z`} />
        <path className="character-delay__tone-line" d={path} />
        {[lowCutHz, highCutHz].map((hz, index) => (
          <line key={index} className="character-delay__cut" x1={position(hz)} x2={position(hz)} y1={0} y2={60} />
        ))}
      </svg>
      <Axis ticks={ticks} />
    </>
  );
}

export function CharacterDelayDisplay({ detail, hostBpm, sampleRate }: Props) {
  const titleId = useId();
  const bank = readCharacterDelayBank(detail);
  const timeline = bank && detail ? echoTimeline(bank, hostBpm, detail.active) : null;

  return (
    <figure className="character-delay" aria-labelledby={titleId}>
      <div className="character-delay__header">
        <span id={titleId} className="character-delay__title">Echo timeline</span>
        <span>Model</span>
      </div>
      {bank && timeline ? (
        <>
          <div className="character-delay__plot">
            <Timeline timeline={timeline} />
            <Tone tone={feedbackTone(bank, sampleRate)} />
          </div>
          <figcaption className="character-delay__caption">
            <span className="character-delay__legend" data-channel="left">{timeline.pingPong ? "Left" : "Stereo"}</span>
            {timeline.pingPong && <span className="character-delay__legend" data-channel="right">Right</span>}
            <span className="character-delay__legend" data-channel="tone">Estimated tone</span>
            {timeline.repeatMs !== null && (
              <span className="character-delay__interval">{formatMs(timeline.repeatMs)} per repeat</span>
            )}
          </figcaption>
        </>
      ) : (
        <div className="character-delay__plot character-delay__plot--empty">Delay settings unavailable</div>
      )}
    </figure>
  );
}
