import { useLayoutEffect } from "react";
import type { ChannelView } from "../api/project";
import type { IconName } from "../kit/icons";

export interface FindBinding {
  run: () => void;
  anchor: () => HTMLElement | null;
  reveal?: () => void;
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

const groups = new Map<string, () => Command[]>();
export function useFindGroup(name: string, read: (() => Command[]) | null) {
  useLayoutEffect(() => {
    if (!read) return;
    groups.set(name, read);
    return () => { if (groups.get(name) === read) groups.delete(name); };
  }, [name, read]);
}

export const commands = () => Array.from(groups.values()).flatMap(read => read());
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
