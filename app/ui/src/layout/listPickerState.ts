export type ListPickerOption = {
  id: string;
  name: string;
  disabled?: boolean;
  description?: string;
};

type Highlight = { id: string; index: number };
export type ListPickerState = { highlight: Highlight | null } | null;

export type ListPickerAction =
  | { type: "open"; fromEnd?: boolean }
  | { type: "move"; direction: 1 | -1 }
  | { type: "edge"; fromEnd: boolean }
  | { type: "search"; key: string }
  | { type: "hover"; id: string }
  | { type: "choose"; id?: string }
  | { type: "dismiss" }
  | { type: "blur" }
  | { type: "options" };

type Transition = { state: ListPickerState; commit: string | null };

export function stepListPicker(
  state: ListPickerState,
  action: ListPickerAction,
  options: readonly ListPickerOption[],
  value: string | null,
): Transition {
  const stay = { state, commit: null };
  if (action.type === "dismiss" || action.type === "blur") return { state: null, commit: null };
  if (action.type === "open" ? state !== null : state === null) return stay;

  const enabled = options.flatMap((option, index) => option.disabled ? [] : [{ id: option.id, index }]);
  const current = enabled.findIndex(({ id }) => id === state?.highlight?.id);
  const highlight = (next: Highlight | undefined): Transition => {
    if (state && state.highlight?.id === next?.id && state.highlight?.index === next?.index) return stay;
    return { state: { highlight: next ?? null }, commit: null };
  };

  switch (action.type) {
    case "open":
      return highlight(enabled.find(({ id }) => id === value) ?? enabled.at(action.fromEnd ? -1 : 0));
    case "edge":
      return highlight(enabled.at(action.fromEnd ? -1 : 0));
    case "move": {
      if (!enabled.length) return stay;
      if (current < 0) return highlight(enabled.at(action.direction === 1 ? 0 : -1));
      return highlight(enabled[(current + action.direction + enabled.length) % enabled.length]);
    }
    case "search": {
      const start = current + 1;
      const key = action.key.toLocaleLowerCase();
      const matches = ({ index }: Highlight) => options[index].name.trimStart().toLocaleLowerCase().startsWith(key);
      return highlight(enabled.slice(start).find(matches) ?? enabled.slice(0, start).find(matches) ?? enabled[current]);
    }
    case "hover": {
      const target = enabled.find(({ id }) => id === action.id);
      return target ? highlight(target) : stay;
    }
    case "choose": {
      const target = action.id === undefined ? enabled[current] : enabled.find(({ id }) => id === action.id);
      if (!target) return stay;
      return { state: null, commit: target.id === value ? null : target.id };
    }
    case "options": {
      if (current >= 0) return highlight(enabled[current]);
      const index = state?.highlight?.index ?? 0;
      // Ties favor the earlier option since enabled is in display order.
      let nearest: Highlight | undefined;
      for (const option of enabled) {
        if (!nearest || Math.abs(option.index - index) < Math.abs(nearest.index - index)) nearest = option;
      }
      return highlight(nearest);
    }
  }
}

export type ListPickerAlign = "start" | "end";
