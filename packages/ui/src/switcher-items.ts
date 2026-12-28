// When the quick switcher offers a "create this note" row.

/** On desktop only when nothing matches (Shift+Enter creates otherwise, as
 * Obsidian); on a phone whenever no note has that exact name, since soft
 * keyboards have no Shift+Enter. */
export function wantsCreateRow(o: { query: string; matches: number; exact: boolean; mobile: boolean }): boolean {
  if (!o.query.trim() || o.exact) return false;
  return o.mobile || o.matches === 0;
}
