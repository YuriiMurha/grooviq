import { beginProjectTransition, settleProjectEdits } from "../project/pending";
import type { PatternEdit, PatternReply, PatternsView } from "./generated/contract";
import { invokeCommand } from "./ipc";

export type { PatternEdit, PatternReply, PatternStamp, PatternsView, RefusalReason as PatternRefusal } from "./generated/contract";

export const patternList = () => invokeCommand("pattern_list");
export const patternEdit = (base: PatternsView, edit: PatternEdit) =>
  invokeCommand("pattern_edit", { generation: base.generation, revision: base.revision, edit });

/** Ends recording and waits for its End/barrier. Admission/queue refusals stop the transition;
 * only the explicit recordingSettling acknowledgement is retried. */
export async function settlePattern(base?: PatternsView, signal?: AbortSignal): Promise<PatternReply> {
  let state = base ?? await patternList();
  const until = performance.now() + 2000;
  let disarmed = false;
  for (;;) {
    signal?.throwIfAborted();
    const reply = await patternEdit(state, { kind: "settle" });
    disarmed ||= reply.settlement.recordingDisarmed;
    if (reply.status === "applied" || reply.reason !== "recordingSettling" || performance.now() >= until) {
      return { ...reply, settlement: { ...reply.settlement, recordingDisarmed: disarmed } };
    }
    state = reply.state;
    await new Promise<void>((resolve) => setTimeout(resolve, 16));
  }
}
export async function patternAction(base: PatternsView, edit: PatternEdit,
  settle: () => Promise<boolean> = settleProjectEdits): Promise<PatternReply> {
  const finish = beginProjectTransition();
  try {
    if (!(await settle())) throw new Error("Pending edits were refused; the pattern change was aborted.");
    if (edit.kind === "select" || edit.kind === "delete" || edit.kind === "deleteWithClips") {
      const settled = await settlePattern(base);
      if (settled.status === "refused") return settled;
    }
    return await patternEdit(base, edit);
  } finally { finish(); }
}
export const patternCreate = (base: PatternsView, name: string) => patternAction(base, { kind: "create", name });
export const patternDuplicate = (base: PatternsView, pattern: number) => patternAction(base, { kind: "duplicate", pattern });
export const patternRename = (base: PatternsView, pattern: number, name: string) => patternAction(base, { kind: "rename", pattern, name });
export const patternSelect = (base: PatternsView, pattern: number) => patternAction(base, { kind: "select", pattern });
export const patternDelete = (base: PatternsView, pattern: number) => patternAction(base, { kind: "delete", pattern });
/** Keep the count and revision the confirmation displayed, even after a refresh. */
export const patternDeleteWithClips = (base: PatternsView, pattern: number, clipCount: number, arrangementRevision: number) =>
  patternAction(base, { kind: "deleteWithClips", pattern, clipCount, arrangementRevision });
export const patternMakeUnique = (base: PatternsView, clip: number) => patternAction(base, { kind: "makeUnique", clip });
