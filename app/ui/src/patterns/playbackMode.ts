import { playlistChanged, staleArrangement } from "../playlist/refusal";
import { arrangementMode, arrangementView, type ArrangementPage } from "../api/arrangement";
import { errorText, projectView } from "../api/project";
import type { PickerState } from "./lifecycle";

type PlayMode = ArrangementPage["playMode"];
export type ModeRead = PlayMode | "unknown";

/** Both states have no selected option. Only the initial read blocks a new choice. */
export function playbackSelection(read: ModeRead | null) {
  return { mode: read === "unknown" ? null : read, modeLoading: read === null };
}

export function modeDisabled(picker: { modePending: boolean; state: Pick<PickerState, "pending">; modeLoading: boolean }) {
  if (picker.modePending) return "Wait for the playback mode to finish changing.";
  if (picker.state.pending) return "Wait for the pattern edit to finish.";
  if (picker.modeLoading) return "Playback mode is loading.";
}

/** Runs inside the session's queued project command. */
export async function applyPlaybackMode(generation: number, next: PlayMode, current: () => boolean,
  publish: (mode: ModeRead, message?: string, stale?: boolean) => void) {
  if (!current()) throw new Error("The project changed before the mode change.");
  const base = await arrangementView();
  if (!current() || base.generation !== generation) throw new Error("The project changed before the mode change.");
  const checkProject = (stamp?: { generation: number }) => {
    if (!current() || (stamp && stamp.generation !== generation)) throw new Error("The project changed during the mode change.");
  };
  const reply = await arrangementMode(base, next);
  checkProject(reply);
  if (reply.status === "refused" && reply.message === staleArrangement) {
    const latest = await arrangementView().catch(() => undefined);
    checkProject(latest);
    publish(latest?.playMode ?? "unknown", undefined, true);
    throw new Error(playlistChanged);
  }
  if (reply.status === "refused") throw new Error(reply.message ?? "The playback mode was refused.");

  // Retry a failed read in this same queue slot. Enqueuing behind our own
  // command would deadlock, and a different project must never be retried.
  const read = async <T extends { generation: number }>(get: () => Promise<T>) => {
    const result = await get().then(value => ({ value }), (error: unknown) => ({ error }));
    checkProject("value" in result ? result.value : undefined);
    return result;
  };
  let canonical = await read(arrangementView);
  let fresh = await read(projectView);
  if ("error" in canonical || "error" in fresh) {
    canonical = await read(arrangementView);
    if ("error" in fresh) fresh = await read(projectView);
  }
  checkProject();
  if ("error" in fresh) {
    publish("value" in canonical ? canonical.value.playMode : "unknown");
    throw fresh.error; // Keep the session's save guard when the project view is unavailable.
  }
  if ("error" in canonical) publish("unknown", errorText(canonical.error));
  else publish(canonical.value.playMode);
  return fresh.value;
}
