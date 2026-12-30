import { ActionError, type ToastAction } from "../toast/action";
import { open } from "@tauri-apps/plugin-dialog";
import { channelSetSample, errorText, type ChannelView, type ProjectView } from "../api/project";
import type { ProjectContextValue } from "../project/context";

/** The sample formats the loader reads. */
export const AUDIO_EXTENSIONS = ["wav", "aif", "aiff", "flac", "mp3", "ogg"];
const AUDIO_FILTER = [{ name: "Audio", extensions: AUDIO_EXTENSIONS }];

/** Asks for one or more sound files; `[]` when the person cancels. */
export async function pickSounds(): Promise<string[]> {
  const picked = await open({ title: "Add sounds", multiple: true, directory: false, filters: AUDIO_FILTER });
  if (picked === null) return [];
  return Array.isArray(picked) ? picked : [picked];
}

/** Asks for the file a channel's missing sample should come from; `null` when cancelled. */
export async function pickSound(title: string): Promise<string | null> {
  const picked = await open({ title, multiple: false, directory: false, filters: AUDIO_FILTER });
  return typeof picked === "string" ? picked : null;
}

export function damagedAudio(message: string, path: string) {
  if (!/^(?:"[\s\S]*": |Media preparation failed: Decode\(")This sample file is damaged \(/.test(message)) return;
  const name = path.split(/[/\\]/).at(-1);
  return (name ? `“${name}”` : "This audio file") + " is damaged. Try another copy of the audio file.";
}

export async function loadSound(path: string, load: () => Promise<ProjectView>, retry: ToastAction) {
  try { return await load(); }
  catch (error) {
    const detail = errorText(error);
    const message = damagedAudio(detail, path);
    if (!message) throw error;
    throw new ActionError(message, retry, detail);
  }
}

export function sameSample(channel: ChannelView, view: ProjectView | null) {
  const now = view?.channels.find(c => c.id === channel.id);
  return !!channel.sampleRevision && now?.sampleRevision === channel.sampleRevision && channel.missing === now.missing;
}

/** Asks for the file `channel`'s sample should come from and points the channel at it (the rack's
 * and the sampler editor's Relink), in the project shown when it was asked. A pick that comes
 * back after the project was replaced is dropped: channel ids start again in a new project. */
export function relinkChannel(
  channel: ChannelView,
  project: Pick<ProjectContextValue, "runFor" | "stamp" | "acceptedView">,
  onError: (message: string) => void,
) {
  const at = project.stamp();
  const current = () => sameSample(channel, project.acceptedView?.() ?? null);
  const retry = () => relinkChannel(channel, project, onError);
  pickSound(`Find the sample for ${channel.name}`).then(
    (path) => {
      if (path === null) return;
      void project.runFor(at, g => loadSound(path, () => channelSetSample(channel.id, path, g),
        { label: channel.missing ? "Find file…" : "Choose file…", current, command: retry }), current);
    },
    (e: unknown) => onError(errorText(e)),
  );
}
