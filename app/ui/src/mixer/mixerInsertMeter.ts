import type { MixerInsertTarget } from "../api/mixer";
import { requestMixerInsertMeter } from "../api/mixerMeter";
import type { MixerInsertMeterCapture, MixerInsertMeterRequest } from "../api/mixerMeter";

const CAPTURE_MAX_AGE_MS = 250;
// Seed from wall time for reloads. The sequence orders opens within a webview even if
// the wall clock changes while it is running.
let latestLease = BigInt(Date.now()) << 16n;

type InsertMeterTransport = (request: MixerInsertMeterRequest) => Promise<MixerInsertMeterCapture | null>;

/** The visible editor owns its timer and closes this reader on stamp or selection change. */
export function openMixerInsertMeter(
  target: MixerInsertTarget,
  request: InsertMeterTransport = requestMixerInsertMeter,
  now = () => performance.now(),
) {
  const selection: MixerInsertMeterRequest = { ...target, lease: ++latestLease, active: true };
  let inFlight: Promise<void> | null = null;
  let polled = false;
  let closed = false;
  let capture: MixerInsertMeterCapture | null = null;
  let lastFrame = 0n;
  let advancedAt = -Infinity;

  async function send(input: MixerInsertMeterRequest) {
    try {
      return await request(input);
    } catch {
      return null;
    }
  }

  return {
    poll(): Promise<void> | null {
      if (closed || inFlight !== null) return null;
      polled = true;
      inFlight = send(selection).then((result) => {
        if (closed) return;
        if (result === null) {
          capture = null;
        } else if (result.frames > lastFrame) {
          lastFrame = result.frames;
          advancedAt = now();
          capture = result;
        }
      }).finally(() => { inFlight = null; });
      return inFlight;
    },
    read(time = now()): MixerInsertMeterCapture | null {
      return time - advancedAt < CAPTURE_MAX_AGE_MS ? capture : null;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      capture = null;
      if (!polled) return;
      await inFlight;
      await send({ ...selection, active: false });
    },
  };
}
