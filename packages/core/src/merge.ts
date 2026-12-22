// Three-way text merge, used when a note changes on disk while it has unsaved edits.

import DiffMatchPatch from "diff-match-patch";

export interface MergeResult {
  text: string;
  /** False if some of the other side's changes could not be applied cleanly. */
  clean: boolean;
}

/**
 * Three-way line merge (diff3 style): apply the changes between `base` and
 * `theirs` on top of `ours`. Changes to different lines merge; both sides
 * changing the same lines, or inserting at the same spot, is a conflict
 * unless the changes are identical. Lines are matched exactly, never
 * fuzzily, so a conflict is never reported as clean. On conflict the
 * conflicting regions keep `ours` and `clean` is false.
 */
export function mergeText(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, clean: true };
  if (base === theirs) return { text: ours, clean: true };
  if (base === ours) return { text: theirs, clean: true };

  const baseLines = splitLines(base);
  const oursHunks = hunks(base, ours);
  const theirsHunks = hunks(base, theirs);
  const all = [
    ...oursHunks.map((h) => ({ ...h, side: 0 as const })),
    ...theirsHunks.map((h) => ({ ...h, side: 1 as const })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);

  let out = "";
  let clean = true;
  let pos = 0;
  let i = 0;
  while (i < all.length) {
    // Collect a group of hunks that touch each other.
    const group = [all[i]!];
    let start = all[i]!.start;
    let end = all[i]!.end;
    i++;
    while (i < all.length && overlaps(all[i]!, start, end)) {
      group.push(all[i]!);
      end = Math.max(end, all[i]!.end);
      i++;
    }
    start = Math.min(...group.map((h) => h.start));
    out += baseLines.slice(pos, start).join("");
    const sides = new Set(group.map((h) => h.side));
    const render = (side: 0 | 1) => applyHunks(baseLines, start, end, group.filter((h) => h.side === side));
    if (sides.size === 1) {
      out += render(group[0]!.side);
    } else {
      const a = render(0);
      const b = render(1);
      if (a !== b) clean = false;
      out += a;
    }
    pos = end;
  }
  out += baseLines.slice(pos).join("");
  return { text: out, clean };
}

interface Hunk {
  /** Replaces base lines [start, end) with `lines`. */
  start: number;
  end: number;
  lines: string[];
}

function splitLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function overlaps(h: Hunk, start: number, end: number): boolean {
  if (h.start < end && start < h.end) return true;
  // Insertions conflict with anything at or around their position.
  if (h.start === h.end) return h.start >= start && h.start <= end;
  return start === end && start >= h.start && start <= h.end;
}

function applyHunks(base: string[], start: number, end: number, hs: Hunk[]): string {
  let out = "";
  let pos = start;
  for (const h of hs) {
    out += base.slice(pos, h.start).join("") + h.lines.join("");
    pos = h.end;
  }
  return out + base.slice(pos, end).join("");
}

function hunks(a: string, b: string): Hunk[] {
  const out: Hunk[] = [];
  let pos = 0;
  let current: Hunk | null = null;
  for (const part of diffLines(a, b)) {
    const lines = splitLines(part.text);
    if (part.op === 0) {
      if (current) out.push(current);
      current = null;
      pos += lines.length;
      continue;
    }
    current ??= { start: pos, end: pos, lines: [] };
    if (part.op === -1) {
      pos += lines.length;
      current.end = pos;
    } else {
      current.lines.push(...lines);
    }
  }
  if (current) out.push(current);
  return out;
}

export interface DiffPart {
  /** -1 removed (only in `a`), 1 added (only in `b`), 0 unchanged. */
  op: -1 | 0 | 1;
  text: string;
}

/** Line-by-line difference between two texts. */
export function diffLines(a: string, b: string): DiffPart[] {
  const dmp = new DiffMatchPatch();
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(a, b);
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);
  return diffs.map(([op, text]) => ({ op: op as -1 | 0 | 1, text }));
}
