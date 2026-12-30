import { createContext } from "react";

export const AreaRecovery = createContext<() => void>(() => {});

export function repeatFailure(previous: number | undefined, now: number) {
  return previous !== undefined && now - previous <= 5000;
}
