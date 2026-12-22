// Fuzzy matching for the quick switcher and command palette.

export interface FuzzyMatch {
  score: number;
  /** Indexes of matched characters in the text, for highlighting. */
  matches: number[];
}

/**
 * Match `query` characters in order inside `text`. Words of the query may match anywhere,
 * in any order ("palette command" matches "Command palette: open").
 * Higher scores are better; null means no match.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, matches: [] };
  const t = text.toLowerCase();
  let score = 0;
  const matches = new Set<number>();
  for (const word of q.split(/\s+/)) {
    const m = matchWord(word, t);
    if (!m) return null;
    score += m.score;
    m.matches.forEach((i) => matches.add(i));
  }
  // Shorter texts win ties.
  score -= t.length * 0.01;
  return { score, matches: [...matches].sort((a, b) => a - b) };
}

function matchWord(word: string, t: string): FuzzyMatch | null {
  // Exact substring is best, at a word start even better.
  const at = t.indexOf(word);
  if (at >= 0) {
    const wordStart = at === 0 || /[\s/\-_.:]/.test(t[at - 1]!);
    return {
      score: 10 + word.length * 2 + (wordStart ? 5 : 0) + (at === 0 ? 3 : 0),
      matches: Array.from({ length: word.length }, (_, i) => at + i),
    };
  }
  // Subsequence: reward consecutive characters and word starts.
  const matches: number[] = [];
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of word) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    score += 1;
    if (found === prev + 1) score += 2;
    if (found === 0 || /[\s/\-_.:]/.test(t[found - 1]!)) score += 2;
    matches.push(found);
    prev = found;
    ti = found + 1;
  }
  return { score, matches };
}

/** Split text into parts for rendering highlighted matches. */
export function highlightParts(text: string, matches: number[]): { text: string; hit: boolean }[] {
  const set = new Set(matches);
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else parts.push({ text: text[i]!, hit });
  }
  return parts;
}
