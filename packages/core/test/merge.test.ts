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
