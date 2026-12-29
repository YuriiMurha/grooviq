import { useEffect, useState } from "react";
import { isProjectReplacing, onProjectReplacing } from "../project/replacement";

/** Show the latest request until it settles. The session publishes accepted
 * values and reports refusals, so either result returns control to the view. */
export function useSubmittedValue<T>(value: T, send: (next: T) => Promise<unknown>) {
  const [submitted, setSubmitted] = useState<{ value: T } | null>(null);
  useEffect(() => {
    if (submitted) return onProjectReplacing(() => setSubmitted(null));
  }, [submitted]);

  const submit = (next: T) => {
    if (isProjectReplacing()) return;
    const request = { value: next };
    setSubmitted(request);
    // Two intervening clicks can request the same value again.
    const settle = () => setSubmitted(current => current === request ? null : current);
    void send(next).then(settle, settle);
  };

  return [submitted?.value ?? value, submit] as const;
}
