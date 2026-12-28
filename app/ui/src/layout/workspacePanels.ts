export type RowFace = "notes" | "sound";
type OpenRow = Readonly<{ channel: number; face: RowFace }>;
export type WorkspacePanels = Readonly<{
  lower: "playlist" | "mixer";
  open: OpenRow | null;
  /** Requested height in CSS pixels. Fitting a short window never overwrites it. */
  height: number | null;
  full: boolean;
}>;

export const INITIAL_WORKSPACE: WorkspacePanels = { lower: "playlist", open: null, height: null, full: false };

export type EscapeLayers = Readonly<{
  dragging: boolean;
  menu: boolean;
  search: boolean;
  browserOverlay: boolean;
  previewing: boolean;
  waitingSound: boolean;
}>;

/** Rule 3. Resolve one target before dismissing anything, including when a drag
 * ends synchronously and the same key would otherwise reach an underlying panel. */
function escapeTarget(state: WorkspacePanels, layers: EscapeLayers) {
  if (layers.dragging) return "drag";
  if (layers.menu) return "menu";
  if (layers.search) return "search";
  if (layers.browserOverlay) return "browser";
  if (state.open) return "row";
  if (layers.waitingSound && !layers.previewing) return "sound";
  return null;
}

export function escapeAction(state: WorkspacePanels, layers: EscapeLayers) {
  return { silencePreview: layers.previewing, dismiss: escapeTarget(state, layers) } as const;
}

export type PanelAction =
  | { type: "playlist"; collapsed?: boolean }
  | { type: "mixer" }
  | { type: "rack" }
  | { type: "face"; channel: number; face: RowFace }
  | { type: "select"; channel: number | null }
  | { type: "add"; channel: number; kind: "synth" | "sampler" }
  | { type: "expand"; channel: number }
  | { type: "resize"; height: number };

/** Map keys to the same actions as the panel and row buttons (rules 2–5). The caller
 * handles modifiers, text fields, modal dialogs and higher-priority Escape targets. */
export function panelShortcut(key: string, selected: number | null, collapsed = false): PanelAction | null {
  switch (key) {
    case "F5": return { type: "playlist", collapsed };
    case "F6": return { type: "rack" };
    case "F7": return selected === null ? null : { type: "face", channel: selected, face: "notes" };
    case "F9": return { type: "mixer" };
    default: return null;
  }
}

/** A mixer never shares the lower area with an open editor. Returning to the Playlist
 * must not resurrect the row it closed (rules 1, 9, 12 and 14). */
export function changePanels(state: WorkspacePanels, action: PanelAction): WorkspacePanels {
  const close = (): WorkspacePanels => state.open ? { ...state, open: null, full: false } : state;
  switch (action.type) {
    case "playlist":
      return { ...(action.collapsed ? close() : state), lower: "playlist", full: false };
    case "mixer":
      return { ...close(), lower: state.lower === "mixer" ? "playlist" : "mixer" };
    case "rack":
      return close();
    case "face": {
      const { channel, face } = action;
      if (state.open?.channel === channel && state.open.face === face) return close();
      return { ...state, lower: "playlist", open: { channel, face }, full: false };
    }
    case "select":
      if (!state.open || state.open.channel === action.channel) return state;
      return action.channel === null ? close() : { ...state, open: { ...state.open, channel: action.channel } };
    case "add":
      return action.kind === "sampler" ? close()
        : { ...state, lower: "playlist", open: { channel: action.channel, face: "notes" }, full: false };
    case "expand":
      return { ...state, lower: "playlist", open: { channel: action.channel, face: "notes" },
        full: !(state.full && state.open?.channel === action.channel) };
    case "resize":
      return state.open && !state.full && Number.isFinite(action.height) && action.height >= 1
        ? { ...state, height: Math.round(action.height) } : state;
  }
}

const large = { playlistStrip: 30, lower: 246, editing: 118 };
const small = { playlistStrip: 26, lower: 170, editing: 62 };

/** Rules 8 and 9. Reserve the lower area before asking the rack to size its rows.
 * The rack supplies its own content height, including the open editor and Add row. */
export function workspaceBudget(state: WorkspacePanels, width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
    throw new RangeError("Invalid workspace dimensions");
  }
  const compact = width <= 900;
  const size = compact ? small : large;
  const collapsed = state.open !== null && (width <= 640 || state.full);
  const minimum = collapsed ? size.playlistStrip : state.open ? size.editing : size.lower;
  const area = Math.floor(height);
  return { area, compact, collapsed, maxRack: Math.max(0, area - minimum) };
}

export function fitWorkspace(budget: ReturnType<typeof workspaceBudget>, contentHeight: number) {
  if (!Number.isFinite(contentHeight) || contentHeight < 0) throw new RangeError("Invalid rack height");
  const content = Math.ceil(contentHeight);
  const rack = budget.collapsed ? budget.maxRack : Math.min(budget.maxRack, content);
  return { rack, lower: budget.area - rack, scroll: content > rack };
}
