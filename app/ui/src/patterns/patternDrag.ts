import { projectGeneration } from "../project/replacement";

export const PATTERN_DRAG_TYPE = "application/x-grooviq-pattern";
type PatternDragPayload = Readonly<{ generation: number; pattern: number }>;
type PatternDrag = Readonly<{ element: HTMLButtonElement; payload: PatternDragPayload; replacements: number }>;

let active: PatternDrag | null = null;
const ended = new Set<() => void>();

// Native dragover exposes types only. This local drag identity is for preview; drop reads the payload.
export function startPatternDrag(element: HTMLButtonElement, payload: PatternDragPayload): PatternDrag {
  endPatternDrag();
  active = { element, payload, replacements: projectGeneration() };
  return active;
}
export const activePatternDrag = () => active;
export function endPatternDrag(drag = active) {
  if (!drag || active !== drag) return;
  active = null;
  for (const listener of ended) listener();
}
export function onPatternDragEnd(listener: () => void) {
  ended.add(listener);
  return () => { ended.delete(listener); };
}
