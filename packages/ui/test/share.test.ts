import { expect, test } from "vitest";
import { sharedTextToMarkdown } from "../src/share";

test("shared links become Markdown links", () => {
  expect(sharedTextToMarkdown({ text: "https://x.org/a", subject: "A [page]" })).toBe(
    "[A page](https://x.org/a)",
  );
  expect(sharedTextToMarkdown({ text: " https://x.org/a " })).toBe("<https://x.org/a>");
  expect(sharedTextToMarkdown({ text: "Just some text" })).toBe("Just some text");
});
