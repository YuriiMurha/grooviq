import { maximizedRows, openHeightRange, openRows, rackFooterHeight, rackRows, type RackLayout } from "../rack/rackLayout";
import { editorFrame } from "./panelLayout";
import { fitWorkspace, type WorkspacePanels, type workspaceBudget } from "./workspacePanels";

type Budget = ReturnType<typeof workspaceBudget>;

/** The workspace owns height. The rack can measure its remaining width independently,
 * even when a vertical scrollbar appears. Both canvases use the same row positions. */
export function fitRowEditor(panels: WorkspacePanels, budget: Budget, channels: readonly number[]) {
  if (!panels.open) return null;
  const openRow = channels.indexOf(panels.open.channel);
  if (openRow < 0) return null;
  const { compact } = budget;
  const frame = editorFrame(compact);
  const { title, inset } = frame;
  const room = budget.maxRack - title - 2 * inset;
  const rowCount = channels.length;
  const sizing = panels.full ? maximizedRows(rowCount, compact, room)
    : openRows(rowCount, compact, room, panels.height ?? undefined);
  const vertical = rackRows({ rowCount, compact, openRow, ...sizing });
  const footer = rackFooterHeight(sizing.rowSize, compact);
  const fit = fitWorkspace(budget, title + 2 * inset + vertical.height + footer);
  return {
    ...fit, ...frame, vertical, footer, rowSize: sizing.rowSize,
    range: panels.full ? null : openHeightRange(rowCount, compact, room),
  };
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
