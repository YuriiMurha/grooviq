import type { AutomationCapture } from "./generated/contract";
import { invokeCommand } from "./ipc";

export function readAutomationMeter({ generation, channel }: Pick<AutomationCapture, "generation" | "channel">, instance: string | null) {
  return invokeCommand("automation_meter", { generation, channel, instance });
}
