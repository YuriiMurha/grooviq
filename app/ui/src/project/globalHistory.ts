import { withRollHistoryBarrier } from "./noteHistory";
import { finishAdjustments } from "./pending";
import type { ArrangementStamp, ProjectHistoryReply } from "../api/arrangement";
import type { PatternsView, PatternStamp } from "../api/patterns";
import type { ProjectView } from "../api/project";
import type { ProjectStamp } from "./context";

export type HistoryEffect = Extract<ProjectHistoryReply, { status: "applied" }>["effect"];
export type HistoryResult = (ProjectHistoryReply & { requested?: ArrangementStamp; missingPattern?: true }) | { status: "blocked" | "stale" | "unsettled" };
export type GlobalHistoryAdapter = Readonly<{
  isCurrent: (origin: ProjectStamp) => boolean;
  blocked: () => boolean;
  /** Flush existing sources before entering the queue; false aborts without native invocation. */
  settle: () => Promise<boolean>;
  /** Existing open-roll barrier THEN session queue, never a newly created parallel queue. */
  ordered: (command: () => Promise<HistoryResult>) => Promise<HistoryResult>;
  stamp: () => ArrangementStamp | Promise<ArrangementStamp>;
  invoke: (stamp: ArrangementStamp, undo: boolean) => Promise<ProjectHistoryReply>;
  notSent?: () => void;
  invokeHead?: (generation: number, undo: boolean, token: string) => Promise<ProjectHistoryReply>;
  /** Read-only, exact target; asynchronous observations must retain the origin fence. */
  refresh?: (effect: HistoryEffect, stamp: ArrangementStamp, origin: ProjectStamp) => Promise<void>;
}>;

// A blocked shortcut leaves no failed edit for the next Save to acknowledge.
export function historySettled(reply: HistoryResult) {
  return reply.status === "applied" || reply.status === "blocked";
}

export async function orderHistoryStep(
  run: (still: () => boolean) => Promise<HistoryResult>, current: () => boolean,
): Promise<HistoryResult> {
  const result = await withRollHistoryBarrier(run, current, historySettled);
  if (result.status === "completed") return result.value;
  if (result.error) throw result.error;
  return { status: result.reason === "blocked" || result.reason === "detached" ? "blocked" : "stale" };
}

export async function dispatchGlobalHistory(origin: ProjectStamp, redo: boolean, adapter: GlobalHistoryAdapter, token?: string): Promise<HistoryResult> {
  // Copy before awaiting: an adapter cannot rebind this intent to the replacement project.
  const captured = { ...origin };
  if (!adapter.isCurrent(captured)) return { status: "stale" };
  if (adapter.blocked()) return { status: "blocked" };
  finishAdjustments();
  if (!await adapter.settle()) return { status: "unsettled" };
  const result = await adapter.ordered(async () => {
    if (!adapter.isCurrent(captured)) return { status: "stale" };
    if (adapter.blocked()) return { status: "blocked" };
    const stamp = await adapter.stamp();
    if (!adapter.isCurrent(captured)) return { status: "stale" };
    if (adapter.blocked()) return { status: "blocked" };
    if (stamp.generation !== captured.generation) return { status: "stale" };
    const until = performance.now() + 2000;
    let selected = token;
    let reply: ProjectHistoryReply;
    for (;;) {
      if (selected === undefined) {
        reply = await adapter.invoke(stamp, !redo);
      } else {
        if (!adapter.invokeHead || !selected) return { status: "blocked" };
        reply = await adapter.invokeHead(captured.generation, !redo, selected);
      }
      if (!adapter.isCurrent(captured) || reply.generation !== captured.generation || reply.revision < stamp.revision) return { status: "stale" };
      // The final recording poll can change the next step. Never resolve a
      // second unlabelled Undo after the first command disarmed recording.
      if (reply.status !== "refused" || reply.reason !== "recordingSettling"
        || !adapter.invokeHead || !reply.token || (selected !== undefined && selected !== reply.token)
        || performance.now() >= until) break;
      selected = reply.token;
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
      if (!adapter.isCurrent(captured)) return { status: "stale" };
      if (adapter.blocked()) return { status: "blocked" };
      if (performance.now() >= until) break;
    }
    if (reply.status === "applied" && (((reply.effect.kind === "notes" || reply.effect.kind === "patternList") && (!Number.isSafeInteger(reply.effect.pattern) || reply.effect.pattern < 0)) ||
      (reply.effect.kind === "samplerTrim" && (!Number.isSafeInteger(reply.effect.channel) || reply.effect.channel < 0)))) throw new Error("Invalid native history target");
    if (reply.status === "applied" && reply.effect.kind !== "empty") await adapter.refresh?.(reply.effect, reply, captured);
    if (!adapter.isCurrent(captured)) return { status: "stale" };
    if (reply.status === "applied" && reply.effect.kind === "arrangement") {
      return { ...reply, requested: { generation: stamp.generation, revision: stamp.revision } };
    }
    return reply;
  });
  // An old reply may already have changed the project. Never invite a retry there.
  if (result.status === "blocked" && adapter.isCurrent(captured)) adapter.notSent?.();
  return result;
}

/** A structured refusal still rejects within the mutation queue, so flush cannot certify it. */
class HistoryOutcome extends Error {
  constructor(readonly result: HistoryResult) { super("History was not applied"); }
}
export type HistoryLaneAdapter = Readonly<{
  enqueueMutation: (command: () => Promise<HistoryResult>) => Promise<HistoryResult>;
  /** A closed roll can prevent a new send. Only project identity fences its reply. */
  canStart?: () => boolean;
  current: () => boolean;
  publishArrangement?: (origin: ProjectStamp, request: ArrangementStamp,
    reply: Extract<ProjectHistoryReply, { status: "applied" }>, current: () => boolean) => Promise<boolean>;
  readView: () => Promise<ProjectView>;
  readPatterns: () => Promise<PatternsView>;
  adopt: (view: ProjectView) => void;
  invalidate: (stamp: PatternStamp) => void;
}>;

/** Runs only in the existing session lane; no settlement or roll wait belongs here. */
export async function runHistoryLane(origin: ProjectStamp, command: () => Promise<HistoryResult>, adapter: HistoryLaneAdapter): Promise<HistoryResult> {
  const captured = { ...origin };
  const requireCurrent = () => { if (!adapter.current()) throw new HistoryOutcome({ status: "stale" }); };
  try {
    return await adapter.enqueueMutation(async () => {
      requireCurrent();
      if (adapter.canStart && !adapter.canStart()) return { status: "blocked" };
      const reply = await command();
      requireCurrent();
      if (reply.status === "blocked") return reply;
      if (reply.status !== "applied" && reply.status !== "refused") throw new HistoryOutcome(reply);
      if (reply.generation !== captured.generation) throw new HistoryOutcome({ status: "stale" });
      if (reply.status === "applied" && reply.effect.kind === "arrangement" && reply.requested && adapter.publishArrangement) {
        const published = await adapter.publishArrangement(captured, reply.requested, reply, adapter.current);
        requireCurrent();
        if (!published) throw new HistoryOutcome({ status: "stale" });
        return reply;
      }
      const view = await adapter.readView();
      requireCurrent();
      if (view.generation !== captured.generation) throw new HistoryOutcome({ status: "stale" });
      let notes: PatternStamp | null = null;
      if (reply.status === "applied" && reply.effect.kind === "notes") {
        const patternId = reply.effect.pattern;
        if (view.pattern.id === patternId) notes = { generation: view.generation, patternId, revision: view.notesRevision };
        else {
          const patterns = await adapter.readPatterns();
          requireCurrent();
          if (patterns.generation !== captured.generation) throw new HistoryOutcome({ status: "stale" });
          const target = patterns.patterns.find((pattern) => pattern.id === patternId);
          if (!target) {
            adapter.adopt(view);
            return { ...reply, missingPattern: true };
          }
          notes = { generation: patterns.generation, patternId, revision: target.revision };
        }
      }
      // Publish the fresh native object, including same-value sampler parameters and capabilities.
      adapter.adopt(view);
      requireCurrent();
      if (notes) adapter.invalidate(notes);
      if (reply.status === "refused") throw new HistoryOutcome(reply);
      return reply;
    });
  } catch (error) {
    if (error instanceof HistoryOutcome) return error.result;
    throw error;
  }
}
