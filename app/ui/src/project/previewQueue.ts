import type { ProjectContextValue, ProjectStamp } from "./context";
import type { ProjectView } from "../api/project";

export type PreviewQueue = NonNullable<ProjectContextValue["enqueueMixPreview"]>;

/** Called inside the session queue. A late refusal belongs only to its original channel. */
export async function runPreview(
  origin: ProjectStamp,
  channel: number,
  work: () => Promise<void>,
  accepted: () => ProjectView | null,
  replacements: () => number,
  failed: (error: unknown) => void,
) {
  const current = () => {
    const view = accepted();
    return view?.generation === origin.generation && replacements() === origin.replacements &&
      view.channels.some(c => c.id === channel);
  };
  if (!current()) return;
  try { await work(); }
  catch (error) { if (current()) failed(error); }
}
