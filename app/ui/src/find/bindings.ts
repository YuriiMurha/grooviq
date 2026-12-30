import { useLayoutEffect } from "react";

export interface FindBinding {
  run: () => void;
  anchor: () => HTMLElement | null;
  reveal?: () => void;
  disabled?: string;
  label?: string;
  place?: string;
  shortcut?: string;
}

const bindings = new Map<string, FindBinding>();
export const bindingFor = (id: string) => bindings.get(id);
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
