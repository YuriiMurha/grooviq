import { nameParts } from "../browser/browser";

/** Keep the browser's ending, but leave the rack more of the start when
 * the split lands in the middle of a word just before a take or key. */
export function channelNameParts(name: string) {
  const parts = nameParts(name);
  const [start, end] = parts;
  if (!start || /\s$/u.test(start)) return parts;
  const tail = /^(\S+\s+)(\S.*)$/u.exec(end);
  return tail ? [start + tail[1], tail[2]] as const : parts;
}
