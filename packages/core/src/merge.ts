// Three-way text merge, used when a note changes on disk while it has unsaved edits.

import DiffMatchPatch from "diff-match-patch";

export interface MergeResult {
  text: string;
  /** False if some of the other side's changes could not be applied cleanly. */
  clean: boolean;
}

/**
 * Apply the changes between `base` and `theirs` on top of `ours`.
 * If both sides made the same edit, it is applied once.
 */
export function mergeText(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, clean: true };
  if (base === theirs) return { text: ours, clean: true };
  if (base === ours) return { text: theirs, clean: true };

  const dmp = new DiffMatchPatch();
  dmp.Match_Threshold = 0.3;
  dmp.Patch_DeleteThreshold = 0.3;
  const patches = dmp.patch_make(base, theirs);
  const [text, applied] = dmp.patch_apply(patches, ours);
  return { text, clean: applied.every(Boolean) };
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
