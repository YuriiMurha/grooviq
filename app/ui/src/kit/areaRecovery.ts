import { createContext } from "react";

export const AreaRecovery = createContext<() => void>(() => {});

export function repeatFailure(previous: number, now: number) {
  return now - previous <= 5000;
}
