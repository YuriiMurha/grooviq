import { useEffect, useState } from "react";
import { autosaveStatus, onAutosaved, onAutosaveFailed, type AutosaveStatus } from "../api/project";
import { autosaveHealth } from "./autosaveHealth";

export function useAutosaveHealth(toast: (message: string, warn: boolean) => void) {
  const [status, setStatus] = useState<AutosaveStatus>({ disabled: null, failure: null });
  useEffect(() => {
    let active = true;
    const health = autosaveHealth(setStatus, (message) => toast(message, true));
    const listeners = [
      onAutosaveFailed((message) => { if (active) health.failed(message); }),
      onAutosaved(() => { if (active) health.succeeded(); }),
    ];
    void Promise.allSettled(listeners).then(async () => {
      if (active) {
        const initial = await autosaveStatus();
        if (active) health.initial(initial);
      }
    }).catch(() => {});
    return () => {
      active = false;
      for (const listener of listeners) void listener.then((stop) => stop(), () => {});
    };
  }, [toast]);
  return status;
}
