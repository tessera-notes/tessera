import { expect, test } from "vitest";
import { mergeText } from "../src/index";

test("non-overlapping edits merge cleanly", () => {
  const base = "line one\nline two\nline three\n";
  const ours = "line ONE\nline two\nline three\n";
  const theirs = "line one\nline two\nline THREE\n";
  expect(mergeText(base, ours, theirs)).toEqual({
    text: "line ONE\nline two\nline THREE\n",
    clean: true,
  });
});

test("one side unchanged takes the other", () => {
  expect(mergeText("a", "a", "b")).toEqual({ text: "b", clean: true });
  expect(mergeText("a", "b", "a")).toEqual({ text: "b", clean: true });
});

test("identical edits applied once", () => {
  expect(mergeText("a", "ab", "ab")).toEqual({ text: "ab", clean: true });
});

test("conflicting edits report not clean", () => {
  const base = "The quick brown fox jumps over the lazy dog";
  const ours = "Completely different sentence written locally here";
  const theirs = "The quick brown fox leaps over the lazy cat";
  expect(mergeText(base, ours, theirs).clean).toBe(false);
});

test("line diff", async () => {
  const { diffLines } = await import("../src/index");
  expect(diffLines("a\nb\nc\n", "a\nB\nc\n")).toEqual([
    { op: 0, text: "a\n" },
    { op: -1, text: "b\n" },
    { op: 1, text: "B\n" },
    { op: 0, text: "c\n" },
  ]);
});

test("similar-looking lines are never matched fuzzily", () => {
  // Both sides replaced the same line with different text: a conflict, even
  // though the lines look alike. A fuzzy patch used to replace ours silently.
  const r = mergeText("token-15-9\n", "token-15-12\ntoken-15-13\n", "token-15-3\ntoken-15-4\ntoken-15-8\n");
  expect(r.clean).toBe(false);
  expect(r.text).toContain("token-15-12\ntoken-15-13\n");
});

test("edits to different lines merge; inserts at the same spot conflict", () => {
  expect(mergeText("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")).toEqual({ text: "A\nb\nC\n", clean: true });
  expect(mergeText("a\nb\n", "A\nb\n", "a\nB\n")).toEqual({ text: "A\nB\n", clean: true });
  expect(mergeText("a\nb\n", "A\nb\n", "a2\nb\n").clean).toBe(false);
  expect(mergeText("x\n", "x\nours\n", "x\ntheirs\n").clean).toBe(false);
  expect(mergeText("one\ntwo\n", "zero\none\ntwo\n", "one\ntwo\nthree\n")).toEqual({ text: "zero\none\ntwo\nthree\n", clean: true });
});

test("a deletion on one side and an edit elsewhere merge", () => {
  expect(mergeText("a\nb\nc\nd\n", "a\nc\nd\n", "a\nb\nc\nD\n")).toEqual({ text: "a\nc\nD\n", clean: true });
  expect(mergeText("a\nb\nc", "a\nB\nc", "a\nb\nc\nd")).toEqual({ text: "a\nB\nc\nd", clean: true });
});
