import { ActionError, type ToastAction } from "../toast/action";
import { open } from "@tauri-apps/plugin-dialog";
import { channelSetSample, errorText, type ChannelView, type ProjectView } from "../api/project";
import type { ProjectContextValue } from "../project/context";

/** The sample formats the loader reads. */
export const AUDIO_EXTENSIONS = ["wav", "aif", "aiff", "flac", "mp3", "ogg"];
const AUDIO_FILTER = [{ name: "Audio", extensions: AUDIO_EXTENSIONS }];

export function singleAudioFile(paths: string[]) {
  const path = paths.length === 1 ? paths[0] : undefined;
  return path && AUDIO_EXTENSIONS.some(ext => path.toLowerCase().endsWith("." + ext)) ? path : undefined;
}

// Both add commands return a project view. Compare with the IDs at the front
// of the edit queue, before sending this command, never with a later render.
export function addedChannel(before: readonly number[] | undefined, reply: ProjectView) {
  if (!before || reply.channels.length !== before.length + 1) return;
  const known = new Set(before);
  const added = reply.channels.filter(c => !known.has(c.id));
  if (added.length === 1) return added[0];
}

let picking = false;
async function choose(title: string, multiple: boolean) {
  if (picking) return null;
  picking = true;
  try { return await open({ title, multiple, directory: false, filters: AUDIO_FILTER }); }
  finally { picking = false; }
}

/** Asks for one or more sound files; `[]` when the person cancels. */
export async function pickSounds(): Promise<string[]> {
  const picked = await choose("Add sounds", true);
  if (picked === null) return [];
  return Array.isArray(picked) ? picked : [picked];
}

/** Asks for the file a channel's missing sample should come from; `null` when cancelled. */
export async function pickSound(title: string): Promise<string | null> {
  const picked = await choose(title, false);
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
  const latest = () => project.acceptedView?.()?.channels.find(c => c.id === channel.id);
  const retry = () => {
    const target = latest();
    if (target) relinkChannel(target, project, onError);
  };
  pickSound(`Find the sample for ${channel.name}`).then(
    (path) => {
      if (path === null) return;
      void project.runFor(at, async g => {
        if (!latest()) throw new Error(`${channel.name} was removed, so its sound wasn’t changed.`);
        return loadSound(path, () => channelSetSample(channel.id, path, g),
          { label: channel.missing ? "Find file…" : "Choose file…", current, command: retry });
      });
    },
    (e: unknown) => onError(errorText(e)),
  );
}
