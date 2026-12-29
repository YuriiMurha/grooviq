import { nameParts } from "../browser/browser";

const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The wide plate keeps both parts of the ending. In less space the middle
 * joins the shrinking prefix, leaving the take or key after one ellipsis. */
export function channelNameParts(name: string) {
  const label = name.trimEnd();
  const [start, end] = nameParts(label);
  if (!start || !end) return [start, "", end] as const;
  // Avoid starting the fixed ending halfway through a word.
  const split = /\s$/u.test(start) ? 0 : /^(\S+\s+)\S/u.exec(end)?.[1].length ?? 0;
  const prefix = start + end.slice(0, split);
  const ending = end.slice(split);
  // Keep a complete take or key, never the last letters of a longer word.
  const token = /[\s_.-]([^\s_.-]+)$/u.exec(label)?.[1];
  if (!token || !ending.endsWith(token) || Array.from(characters.segment(token)).length > 3) {
    return [prefix, ending, ""] as const;
  }
  return [prefix, ending.slice(0, -token.length), token] as const;
}
