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
  const area = Math.floor(height);
  // Keep the mixer tools, fader, level and pan in view when the rack can spare the room.
  const lower = state.lower === "mixer" ? Math.max(size.lower, Math.min(280, area - 80)) : size.lower;
  const minimum = collapsed ? size.playlistStrip : state.open ? size.editing : lower;
  return { area, compact, collapsed, maxRack: Math.max(0, area - minimum) };
}

export function fitWorkspace(budget: ReturnType<typeof workspaceBudget>, contentHeight: number) {
  if (!Number.isFinite(contentHeight) || contentHeight < 0) throw new RangeError("Invalid rack height");
  const content = Math.ceil(contentHeight);
  const rack = budget.collapsed ? budget.maxRack : Math.min(budget.maxRack, content);
  return { rack, lower: budget.area - rack, scroll: content > rack };
}

/** Before notes move inside a row, keep at least one rack row and the usable
 * note area. Only a viewport too short for both needs a shared scroll range. */
export function fitEditors(
  budget: ReturnType<typeof workspaceBudget>,
  rackContent: number,
  minimum: { rack: number; roll: number } | null,
) {
  if (!minimum) {
    const fit = fitWorkspace(budget, rackContent);
    return { ...fit, channels: fit.rack, notes: 0, collapsed: false };
  }
  // Preserve the old half-window editor until the in-row roll has its own sizing.
  const roll = Math.max(minimum.roll, Math.ceil(budget.area / 2));
  const collapsed = budget.collapsed || budget.compact || budget.maxRack - Math.ceil(rackContent) < roll;
  const lower = collapsed ? (budget.compact ? small : large).playlistStrip : budget.area - budget.maxRack;
  const rack = Math.max(0, budget.area - lower);
  const channels = Math.max(minimum.rack, Math.min(Math.ceil(rackContent), rack - roll));
  return { rack, lower: budget.area - rack, collapsed, scroll: rackContent > channels,
    channels, notes: Math.max(roll, rack - channels) };
}
