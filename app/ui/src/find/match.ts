interface Searchable {
  id: string;
  label: string;
  aliases?: readonly string[];
}

function fold(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function inOrder(label: string, term: string) {
  let start = 0;
  for (const letter of term) {
    const at = label.indexOf(letter, start);
    if (at === -1) return false;
    start = at + letter.length;
  }
  return true;
}

function termRank(term: string, label: string, words: string[], aliases: string[]) {
  if (words.includes(term)) return 1;
  if (words.some(word => word.startsWith(term))) return 2;
  if (aliases.some(word => word.startsWith(term))) return 3;
  return inOrder(label, term) ? 4 : -1;
}

/** Fold the catalogue once. Each bucket retains table order, even when a command is disabled. */
export function indexCommands<T extends Searchable>(entries: readonly T[], suggestions: readonly string[]) {
  const index = entries.map(entry => {
    const label = fold(entry.label);
    return { entry, label, words: label.split(" "), aliases: (entry.aliases ?? []).flatMap(alias => fold(alias).split(" ")) };
  });
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const initial: T[] = [];
  for (const id of suggestions) {
    const entry = byId.get(id);
    if (!entry) continue;
    initial.push(entry);
    byId.delete(id);
    if (initial.length === 7) break;
  }

  return (query: string): readonly T[] => {
    if (!query.trim()) return initial;
    const text = fold(query);
    if (!text) return [];
    const terms = text.split(" ");
    const groups: T[][] = [[], [], [], [], [], []];
    for (const { entry, label, words, aliases } of index) {
      let rank = 0;
      // “pattern” should reach Patterns before Play mode: Pattern.
      if (label === text + "s") rank = 1;
      else if (text !== label) {
        for (const term of terms) {
          const score = termRank(term, label, words, aliases);
          if (score === -1) { rank = -1; break; }
          rank = Math.max(rank, score + 1);
        }
      }
      if (rank !== -1) groups[rank].push(entry);
    }
    return groups.flat();
  };
}
