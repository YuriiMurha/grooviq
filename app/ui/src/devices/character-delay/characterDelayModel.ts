import { CHARACTER_DELAY_DIVISIONS, CHARACTER_DELAY_PARAMS } from "./characterDelayParams";

type Echo = Readonly<{ ms: number; channel: "left" | "right" | "stereo"; gain: number }>;

type EchoTimeline = Readonly<{
  status: "echoes" | "dry" | "bypassed" | "waiting-for-tempo";
  repeatMs: number | null;
  windowMs: number | null;
  pingPong: boolean;
  echoes: readonly Echo[];
}>;

const MAX_ECHOES = 6;
const MIN_HZ = 20;
const TONE_STEPS = 120;

/** Nominal wet gain and feedback for a bank admitted by readCharacterDelayBank. The estimate
 * leaves out input-dependent colour, filters, ducking, modulation and output trim. */
export function echoTimeline(bank: readonly number[], hostBpm: number | null | undefined, active: boolean): EchoTimeline {
  const [sync, division, timeMs, feedback, ping, , , mix] = bank;
  const pingPong = Math.fround(ping) >= 0.5;
  const tempo = CHARACTER_DELAY_PARAMS[8];
  const repeatMs = Math.fround(sync) < 0.5
    ? timeMs
    : hostBpm != null && Number.isFinite(hostBpm) && hostBpm > 0
      ? CHARACTER_DELAY_DIVISIONS[Math.round(Math.fround(division))].beats * 60000 / Math.min(tempo.max, Math.max(tempo.min, hostBpm))
      : null;
  const windowMs = repeatMs === null ? null : 500 * 2 ** Math.ceil(Math.log2(repeatMs * 5 / 500));
  const echoes: Echo[] = [];
  if (!active) return { status: "bypassed", repeatMs, windowMs, pingPong, echoes };
  if (Math.fround(mix) === 0) return { status: "dry", repeatMs, windowMs, pingPong, echoes };
  if (repeatMs === null || windowMs === null) return { status: "waiting-for-tempo", repeatMs, windowMs, pingPong, echoes };

  const wetGain = Math.sin(mix * Math.PI / 2);
  const count = Math.fround(feedback) === 0 ? 1 : Math.min(MAX_ECHOES, Math.floor(windowMs / repeatMs));
  for (let i = 0; i < count; i++) {
    echoes.push({
      ms: repeatMs * (i + 1),
      gain: wetGain * feedback ** i,
      channel: pingPong ? (i % 2 === 0 ? "left" : "right") : "stereo",
    });
  }
  return { status: "echoes", repeatMs, windowMs, pingPong, echoes };
}

/** Magnitude of the cascaded second-order Butterworth HP/LP in dB, at their settled cutoffs.
 * The tangent ratios are the bilinear-warped frequencies of the native digital biquads. */
export function wetFilterDb(hz: number, lowCutHz: number, highCutHz: number, sampleRate: number): number {
  if (hz <= 0 || hz >= sampleRate / 2) return -Infinity;
  const warped = (f: number) => Math.tan(Math.PI * f / sampleRate);
  const f = warped(hz);
  return -10 * (Math.log10(1 + (warped(lowCutHz) / f) ** 4) + Math.log10(1 + (f / warped(highCutHz)) ** 4));
}

/** Log-frequency samples of just the wet-path filters, independent of bypass or Mix. */
export function feedbackTone(bank: readonly number[], hostSampleRate?: number) {
  const sampleRate = hostSampleRate !== undefined && Number.isFinite(hostSampleRate)
    ? Math.min(192000, Math.max(22050, hostSampleRate))
    : 48000;
  const lowCutHz = bank[5];
  const highCutHz = Math.min(bank[6], 0.45 * sampleRate);
  const maxHz = Math.min(20000, sampleRate / 2);
  const points = Array.from({ length: TONE_STEPS + 1 }, (_, i) => {
    const x = i / TONE_STEPS;
    const hz = i === TONE_STEPS ? maxHz : MIN_HZ * (maxHz / MIN_HZ) ** x;
    return { x, hz, db: wetFilterDb(hz, lowCutHz, highCutHz, sampleRate) };
  });
  return { lowCutHz, highCutHz, sampleRate, minHz: MIN_HZ, maxHz, points };
}
