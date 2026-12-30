import params from "../../../../tests/fixtures/device-params.json";
import type { AutomationCapture as WireCapture } from "../api/generated/contract";
import type { LiveFrame } from "../live/decode";
import { subscribeInstrumentPoll } from "./instrumentClock";

export type AutomationCapture = Readonly<WireCapture>;
export type InstrumentTarget = Pick<AutomationCapture, "generation" | "channel" | "kind">;
export type ReadAutomation = (target: InstrumentTarget, instance: string | null) => Promise<AutomationCapture | null>;
export interface AutomationReader {
  value(id: string): number | undefined;
  subscribe(id: string, notify: () => void): () => void;
}

type Transport = Pick<LiveFrame, "playing" | "frames" | "appliedSeekId">;
const expiryMs = 250;
const empty = Object.freeze({}) as AutomationCapture["values"];
const specs = {
  sampler: new Map(params.sampler.map(p => [p.id, p])),
  synth: new Map(params.synth.map(p => [p.id, p])),
};

function validValues(kind: InstrumentTarget["kind"], values: AutomationCapture["values"]) {
  const spec = specs[kind];
  return values && typeof values === "object" && !Array.isArray(values) &&
    Object.keys(values).length <= spec.size && Object.entries(values).every(([id, value]) => {
      const p = spec.get(id);
      return p && Number.isFinite(value) && value >= p.min && value <= p.max &&
        (!p.stepped || Number.isInteger(value));
    });
}

/** One host can render two surfaces. A snapshot only wakes controls whose value changed. */
export function createAutomationReader(target: InstrumentTarget, schedule = subscribeInstrumentPoll) {
  const listeners = new Map<string, Set<() => void>>();
  let values = empty;
  let epoch = 0;
  let instance: string | null = null;
  let lastFrame = -1n;
  let transportFrame: bigint | null = null;
  let seekId = 0n;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;

  function publish(next: AutomationCapture["values"]) {
    const before = values;
    values = next;
    for (const [id, observers] of listeners) {
      if (before[id] !== next[id]) observers.forEach(notify => notify());
    }
  }

  function clear() {
    if (values !== empty) publish(empty);
  }

  function expire() {
    // A reply requested for the retired instance may still be in flight.
    epoch++;
    instance = null;
    clear();
  }

  function reset() {
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(expiry);
    lastFrame = -1n;
    transportFrame = null;
    expire();
  }

  async function poll(read: ReadAutomation) {
    const at = epoch, started = performance.now();
    let capture;
    try {
      capture = await read(target, instance);
    } catch {
      if (at === epoch) clear();
      return;
    }
    // A racing publication can miss one read. Keep the last value until its original expiry.
    if (epoch !== at || transportFrame === null || capture === null) return;
    if (performance.now() - started >= expiryMs || capture.generation !== target.generation || capture.channel !== target.channel ||
        capture.kind !== target.kind || (instance !== null && instance !== capture.instance) ||
        typeof capture.instance !== "string" || typeof capture.frames !== "string" ||
        !/^[1-9]\d{0,19}$/.test(capture.instance) || BigInt(capture.instance) > 0xffffffffffffffffn ||
        !/^(0|[1-9]\d{0,19})$/.test(capture.frames) ||
        capture.appliedSeekId !== String(seekId) || !validValues(target.kind, capture.values)) {
      clear();
      return;
    }
    const frame = BigInt(capture.frames);
    if (frame <= lastFrame || frame > 0xffffffffffffffffn) return;
    instance = capture.instance;
    lastFrame = frame;
    clearTimeout(expiry);
    publish(capture.values);
    // Repeated reads of a frozen clock cannot keep an old value alive.
    expiry = setTimeout(expire, expiryMs);
  }

  function observe(frame: Transport | null, read: ReadAutomation) {
    // A torn live packet carries zero. Once a seek has landed its receipt persists.
    const sought = !!frame && frame.appliedSeekId !== 0n && frame.appliedSeekId !== seekId;
    if (sought) seekId = frame.appliedSeekId;
    if (!frame?.playing) {
      if (transportFrame !== null) reset();
      return;
    }
    if (transportFrame === null || sought || frame.frames < transportFrame) {
      reset();
      unsubscribe = schedule(() => poll(read));
    }
    transportFrame = frame.frames;
  }

  const reader: AutomationReader = {
    value: id => Object.hasOwn(values, id) ? values[id] : undefined,
    subscribe(id, notify) {
      const set = listeners.get(id) ?? new Set();
      set.add(notify);
      listeners.set(id, set);
      return () => {
        set.delete(notify);
        if (!set.size) listeners.delete(id);
      };
    },
  };
  return { reader, observe, reset };
}

export function displayedParam(moving: number | undefined, automated: number | undefined, stored: number) {
  return { value: moving ?? automated ?? stored, automated: automated !== undefined };
}
