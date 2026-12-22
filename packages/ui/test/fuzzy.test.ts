import { expect, test } from "vitest";
import { fuzzyMatch, highlightParts } from "../src/fuzzy";

test("substring beats subsequence, word start beats middle", () => {
  const a = fuzzyMatch("note", "My Note")!;
  const b = fuzzyMatch("note", "n o t e s")!;
  const c = fuzzyMatch("note", "Denote")!;
  expect(a.score).toBeGreaterThan(b.score);
  expect(a.score).toBeGreaterThan(c.score);
});

test("words match in any order", () => {
  expect(fuzzyMatch("palette command", "Command palette: Open")).not.toBeNull();
  expect(fuzzyMatch("xyz", "Command palette")).toBeNull();
});

test("subsequence matches and highlights", () => {
  const m = fuzzyMatch("cmdp", "Command palette")!;
  expect(m).not.toBeNull();
  expect(highlightParts("ab", [1])).toEqual([
    { text: "a", hit: false },
    { text: "b", hit: true },
  ]);
});
