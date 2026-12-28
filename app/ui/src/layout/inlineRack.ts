import { maximizedRows, openRows, rackFooterHeight, rackRows, resizeLimits, type RackLayout } from "../rack/rackLayout";
import { editorFrame } from "./panelLayout";
import { fitWorkspace, type WorkspacePanels, type workspaceBudget } from "./workspacePanels";

type Budget = ReturnType<typeof workspaceBudget>;
export type HeightPreview = Readonly<{ height: number; rack: number }>;

/** The workspace owns height. The rack can measure its remaining width independently,
 * even when a vertical scrollbar appears. Both canvases use the same row positions. */
export function fitRowEditor(panels: WorkspacePanels, budget: Budget, channels: readonly number[], gridBar = 0, preview: HeightPreview | null = null) {
  if (!panels.open) return null;
  const openRow = channels.indexOf(panels.open.channel);
  if (openRow < 0) return null;
  const { compact } = budget;
  const frame = editorFrame(compact);
  const { title, inset } = frame;
  const frameHeight = title + 2 * inset + gridBar;
  const room = budget.maxRack - frameHeight;
  const rowCount = channels.length;
  const range = panels.full ? null : resizeLimits(rowCount, openRow, compact, room, panels.height);
  const requested = preview?.height ?? panels.height ?? undefined;
  const sizing = panels.full ? maximizedRows(rowCount, compact, room)
    : openRows(rowCount, compact, room, requested);
  const vertical = rackRows({ rowCount, compact, openRow, ...sizing });
  const footer = rackFooterHeight(sizing.rowSize, compact);
  const content = frameHeight + vertical.height + footer;
  // The rack filled its budget before it had to shrink any rows. Keep that
  // boundary through the transition, including when a pointer skips pixels.
  const reserved = range && requested !== undefined && sizing.rowSize !== range.largest
    ? budget.maxRack : preview?.rack ?? 0;
  const fit = fitWorkspace(budget, Math.max(content, Math.min(reserved, budget.maxRack)));
  return { ...fit, ...frame, vertical, footer, rowSize: sizing.rowSize, range };
}

/** Called for opening, selecting and resizing only. Keep the plate and its editor
 * together. In a very short window prefer the plate over the editor's lower edge. */
export function revealRow(layout: Pick<RackLayout, "open" | "rows">, scrollTop: number, viewport: number, inset: number) {
  const { open, rows } = layout;
  if (!open || viewport <= 0) return scrollTop;
  const top = rows[open.row].top + inset;
  const bottom = open.top + open.height + inset;
  return Math.min(top, Math.max(scrollTop, bottom - viewport));
}
