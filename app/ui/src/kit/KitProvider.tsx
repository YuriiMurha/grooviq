import { CSPProvider } from "@base-ui/react/csp-provider";
import { SharedTooltip } from "./SharedTooltip";
import type { ReactNode } from "react";

export function KitProvider({ children }: { children: ReactNode }) {
  return <CSPProvider disableStyleElements>{children}<SharedTooltip /></CSPProvider>;
}
