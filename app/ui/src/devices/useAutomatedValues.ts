import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { readAutomationMeter } from "../api/automationMeter";
import { subscribeInstrumentTransport } from "../live/client";
import { isProjectReplacementPending, onProjectReplacing } from "../project/replacement";
import { createAutomationReader, displayedParam, type AutomationReader, type InstrumentTarget, type ReadAutomation } from "./automatedValues";

/** Mount once in the channel host, never in the individual surfaces. */
export function useAutomatedValues(generation: number, channel: number, kind: InstrumentTarget["kind"],
  active: boolean, read: ReadAutomation = readAutomationMeter): AutomationReader {
  const host = useMemo(() => createAutomationReader({ generation, channel, kind }), [generation, channel, kind]);
  useLayoutEffect(() => {
    if (!active) return;
    const stop = subscribeInstrumentTransport(frame => {
      if (!document.hidden && !isProjectReplacementPending()) host.observe(frame, read);
    });
    const off = onProjectReplacing(host.reset);
    document.addEventListener("visibilitychange", host.reset);
    return () => {
      stop();
      off();
      document.removeEventListener("visibilitychange", host.reset);
      host.reset();
    };
  }, [active, host, read]);
  return host.reader;
}

/** Presentation only. Edits and gesture cancellation continue to use the accepted project value. */
export function useDisplayedParam(reader: AutomationReader, id: string, moving: number | undefined, stored: number) {
  const subscribe = useCallback((notify: () => void) => reader.subscribe(id, notify), [reader, id]);
  const automated = useSyncExternalStore(subscribe, () => moving === undefined ? reader.value(id) : undefined);
  return displayedParam(moving, automated, stored);
}
