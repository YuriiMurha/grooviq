import { nameParts } from "../browser/browser";

const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The wide plate keeps both parts of the ending. In less space the middle
 * joins the shrinking prefix, leaving the take or key after one ellipsis. */
export function channelNameParts(name: string) {
  const [start, end] = nameParts(name);
  if (!start || !end) return [start, "", end] as const;
  // Avoid starting the fixed ending halfway through a word.
  const split = /\s$/u.test(start) ? 0 : /^(\S+\s+)\S/u.exec(end)?.[1].length ?? 0;
  const prefix = start + end.slice(0, split);
  const ending = end.slice(split);
  const word = /\S+$/u.exec(ending)?.[0] ?? ending;
  const offsets = Array.from(characters.segment(word), part => part.index);
  const take = offsets.length <= 3 ? word : word.slice(offsets.at(-2));
  return [prefix, ending.slice(0, -take.length), take] as const;
}
