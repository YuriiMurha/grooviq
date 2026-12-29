import { editorFrame } from "./panelLayout";
import { isCompactWindow } from "./compactWindow";

type OpenRow = Readonly<{ channel: number }>;
/** One explicit click in the rack. A displayed strip number can be reused after a removal. */
export type MixerTarget = Readonly<{ generation: number; channel: number; track?: number }>;
export type WorkspacePanels = Readonly<{
  lower: "playlist" | "mixer";
  mixerTarget?: MixerTarget;
  open: OpenRow | null;
  /** Requested height in CSS pixels. Fitting a short window never overwrites it. */
  height: number | null;
  full: boolean;
}>;

export const INITIAL_WORKSPACE: WorkspacePanels = { lower: "playlist", open: null, height: null, full: false };

type EscapeLayers = Readonly<{
  dragging: boolean;
  menu: boolean;
}>;

/** Rule 3. Resolve one target before dismissing anything, including when a drag
 * ends synchronously and the same key would otherwise reach an underlying panel. */
export function escapeAction(state: WorkspacePanels, layers: EscapeLayers) {
  if (layers.dragging) return "drag";
  if (layers.menu) return "menu";
  return state.open ? "row" : null;
}

export type PanelAction =
  | { type: "playlist"; collapsed?: boolean }
  | { type: "mixer"; target?: MixerTarget }
  | { type: "rack" }
  | { type: "notes"; channel: number }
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
    case "F7": return selected === null ? null : { type: "notes", channel: selected };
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
      return { ...close(), lower: !action.target && state.lower === "mixer" ? "playlist" : "mixer",
        mixerTarget: action.target };
    case "rack":
      return close();
    case "notes": {
      const { channel } = action;
      if (state.open?.channel === channel) return close();
      return { ...state, lower: "playlist", open: { channel }, full: false };
    }
    case "select":
      if (!state.open || state.open.channel === action.channel) return state;
      return action.channel === null ? close() : { ...state, open: { channel: action.channel } };
    case "add":
      return action.kind === "sampler" ? close()
        : { ...state, lower: "playlist", open: { channel: action.channel }, full: false };
    case "expand":
      return { ...state, lower: "playlist", open: { channel: action.channel },
        full: !(state.full && state.open?.channel === action.channel) };
    case "resize":
      return state.open && !state.full && Number.isFinite(action.height) && action.height >= 1 && Number.isSafeInteger(Math.round(action.height))
        ? { ...state, height: Math.round(action.height) } : state;
  }
}

const large = { playlistStrip: 30, lower: 246, editing: 118 };
const small = { playlistStrip: 26, lower: 170, editing: 62 };

/** Rules 8 and 9. Reserve the lower area before asking the rack to size its rows.
 * The rack supplies its own content height, including the open editor and Add row. */
export function workspaceBudget(state: WorkspacePanels, width: number, height: number, playlist = 0) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(playlist) || width < 0 || height < 0 || playlist < 0) {
    throw new RangeError("Invalid workspace dimensions");
  }
  const compact = isCompactWindow(width);
  const size = compact ? small : large;
  const area = Math.floor(height);
  const editor = editorFrame(compact).minimum;
  const track = Math.max(size.editing, playlist);
  const collapsed = state.open !== null && (state.full || area < track + editor);
  // Keep the mixer tools, fader, level and pan in view when the rack can spare the room.
  const lower = state.lower === "mixer" ? Math.max(size.lower, Math.min(area >= 600 ? 348 : 280, area - 80)) : size.lower;
  const minimum = collapsed ? size.playlistStrip : state.open ? track : lower;
  return { area, compact, collapsed, maxRack: Math.max(0, area - minimum) };
}

export function fitWorkspace(budget: ReturnType<typeof workspaceBudget>, contentHeight: number) {
  if (!Number.isFinite(contentHeight) || contentHeight < 0) throw new RangeError("Invalid rack height");
  const content = Math.ceil(contentHeight);
  const rack = budget.collapsed ? budget.maxRack : Math.min(budget.maxRack, content);
  return { rack, lower: budget.area - rack, scroll: content > rack };
}
