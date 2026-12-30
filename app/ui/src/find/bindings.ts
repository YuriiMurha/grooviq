import { useLayoutEffect } from "react";
import type { ChannelView } from "../api/project";
import type { IconName } from "../kit/icons";

export interface FindBinding {
  run: () => void;
  anchor: () => HTMLElement | null;
  reveal?: () => void;
  locateOnly?: boolean;
  revealWhenReady?: (point: (element: HTMLElement) => void) => void;
  disabled?: string;
  label?: string;
  place?: string;
  shortcut?: string;
  target?: string;
  channel?: ChannelView;
}

export type Command = FindBinding & {
  id: string; label: string; place: string; icon: IconName; aliases?: readonly string[];
};

const order = ["roll", "clips", "mix", "fx", "folders"] as const;
const groups = new Map<string, () => Command[]>();
export function useFindGroup(name: typeof order[number], read: (() => Command[]) | null) {
  useLayoutEffect(() => {
    if (!read) return;
    groups.set(name, read);
    return () => { if (groups.get(name) === read) groups.delete(name); };
  }, [name, read]);
}

export const commands = () => order.flatMap(name => groups.get(name)?.() ?? []);
const bindings = new Map<string, FindBinding>();
export const bindingFor = (id: string): FindBinding | undefined =>
  bindings.get(id) ?? groups.get(id.split("/")[0])?.().find(item => item.id === id);
export const bindingIds = () => bindings.keys();

/** Read on opening, filtering and activation. Editing a control never rerenders the search host. */
export function useFindBindings(group: Record<string, FindBinding>) {
  useLayoutEffect(() => {
    const entries = Object.entries(group);
    for (const [id, binding] of entries) bindings.set(id, binding);
    return () => {
      for (const [id, binding] of entries) if (bindings.get(id) === binding) bindings.delete(id);
    };
  }, [group]);
}

if (import.meta.env.MODE === "e2e") {
  Object.assign(window, { __findMissingTargets: () => commands().filter(item => {
    const target = item.anchor();
    return target ? !target.isConnected || !target.getClientRects().length : !item.disabled;
  }).map(item => item.id) });
}
