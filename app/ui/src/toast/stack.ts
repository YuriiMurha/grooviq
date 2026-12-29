import type { bindAction } from "./action";

export interface Toast {
  id: number;
  message: string;
  warn: boolean;
  action?: ReturnType<typeof bindAction>;
  detail?: string;
}

export function addToast(stack: readonly Toast[], next: Toast) {
  // A repeated warning gets the new target, details and full reading time.
  const others = stack.filter(t => t.message !== next.message ||
    t.action?.label !== next.action?.label || t.action?.command !== next.action?.command);
  return [...others.slice(-2), next];
}
