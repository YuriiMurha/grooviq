import type { ArrangementOperation, ArrangementReply, ArrangementStamp, ProjectHistoryReply } from "../api/arrangement";
import type { ProjectView } from "../api/project";
import type { PlaylistSnapshot } from "./store";

type AppliedHistory = Extract<ProjectHistoryReply, { status: "applied" }>;
type Row = PlaylistSnapshot["clips"][number];
const uint = (n: number, max = 0xffffffff) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const maxTick = 38_400_000;

function matchesEdit(ops: readonly ArrangementOperation[], ids: readonly number[], index: number,
  previous: Row | null, next: Row | null, total: number) {
  if (ops.length !== 1) return false;
  const op = ops[0];
  if (op.kind === "deleteClip") return !ids.length && previous?.id === op.clip && next === null;
  if (!next || next.content.type !== "pattern") return false;
  if (op.kind === "createClip") {
    if (previous || index !== total || ids.length !== 1 || ids[0] !== next.id ||
        op.track !== next.track || op.name !== next.name || op.muted !== next.muted) return false;
  } else {
    if ((op.kind !== "move" && op.kind !== "resize") || ids.length || !previous || previous.id !== op.clip ||
        previous.name !== next.name || previous.muted !== next.muted ||
        next.track !== (op.kind === "move" ? op.track : previous.track)) return false;
  }
  const content = op.kind === "move" ? previous!.content : op.content;
  return op.startTick === next.startTick && content.type === "pattern" && content.pattern === next.content.pattern &&
    content.offsetTick === next.content.offsetTick && content.lengthTicks === next.content.lengthTicks;
}

/** One row in insertion order. Any ambiguity requires the ordinary coherent read. */
export function applyClipPatch(snapshot: PlaylistSnapshot | null, request: ArrangementStamp,
  reply: ArrangementReply | AppliedHistory, operations?: readonly ArrangementOperation[]): { snapshot: PlaylistSnapshot; view: ProjectView } | null {
  const patch = reply.patch;
  if (!snapshot?.complete || !patch || reply.status !== "applied" ||
      request.generation !== snapshot.generation || request.revision !== snapshot.revision ||
      patch.baseGeneration !== snapshot.generation || patch.baseRevision !== snapshot.revision ||
      reply.generation !== snapshot.generation || !Number.isSafeInteger(reply.revision) || reply.revision !== snapshot.revision + 1 ||
      patch.previousTotal !== snapshot.total || snapshot.total !== snapshot.clips.length || !uint(patch.total, 100_000) ||
      !Array.isArray(patch.rows) || patch.rows.length !== 1 || !patch.rows[0] ||
      patch.view?.generation !== snapshot.generation || !uint(patch.view.pattern?.id) ||
      !uint(patch.view.notesRevision) || !uint(patch.view.patternRevision, Number.MAX_SAFE_INTEGER) ||
      snapshot.sourcePeriods[patch.view.pattern.id] !== patch.view.pattern.steps * 240 ||
      !Array.isArray(patch.view.channels) || !Array.isArray(patch.pendingRequests) ||
      !patch.pendingRequests.every(id => uint(id, Number.MAX_SAFE_INTEGER)) ||
      !Array.isArray(patch.warnings) || !patch.warnings.every(warning => typeof warning === "string") ||
      !(patch.songError === null || typeof patch.songError === "string")) return null;

  const { index, previousId, replacement } = patch.rows[0];
  if (!uint(index, snapshot.total) || (previousId !== null && !uint(previousId)) ||
      (previousId === null && !replacement) || (replacement !== null && (!replacement || typeof replacement !== "object"))) return null;
  const previous = previousId === null ? null : snapshot.clips[index];
  if (previousId !== null && (previous?.id !== previousId || previous.content.type !== "pattern")) return null;
  if (patch.total !== snapshot.total + Number(previousId === null) - Number(replacement === null)) return null;
  if (replacement) {
    const { id, track, startTick, content } = replacement;
    if (!uint(id) || !snapshot.tracks.some(t => t.id === track) || typeof replacement.name !== "string" ||
        typeof replacement.muted !== "boolean" || !uint(startTick, maxTick - 1) || content?.type !== "pattern" ||
        !uint(content.pattern) || !Object.hasOwn(snapshot.sourcePeriods, content.pattern) ||
        !uint(content.offsetTick, maxTick) || !uint(content.lengthTicks, maxTick - startTick) || !content.lengthTicks ||
        (previous ? previous.id !== id || previous.content.type !== "pattern" || previous.content.pattern !== content.pattern
          : snapshot.clips.some(clip => clip.id === id))) return null;
  }
  if ("effect" in reply) {
    if (operations || reply.effect.kind !== "arrangement") return null;
  } else if (!operations || !Array.isArray(reply.createdIds) || !reply.changed || reply.reload || reply.request !== null ||
      !matchesEdit(operations, reply.createdIds, index, previous, replacement, snapshot.total)) return null;

  const clips = snapshot.clips.slice();
  if (replacement === null) clips.splice(index, 1);
  else if (previousId === null) clips.splice(index, 0, replacement);
  else clips[index] = replacement;
  const { total, pendingRequests, songError, warnings } = patch;
  return { snapshot: { ...snapshot, revision: reply.revision, clips, total, pendingRequests, songError, warnings },
    view: patch.view as ProjectView };
}
