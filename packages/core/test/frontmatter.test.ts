import { describe, expect, test } from "vitest";
import {
  coerceValue,
  getFrontMatterInfo,
  inferType,
  processFrontMatter,
  propertyType,
} from "../src/frontmatter";

describe("processFrontMatter", () => {
  test("rewrites the block like Obsidian and keeps the body", () => {
    const text = "---\ntitle: Hi\ntags: [a, b]\n---\nBody text\n";
    const out = processFrontMatter(text, (p) => {
      p.rating = 5;
      p.done = true;
      p.related = "[[Other]]";
      p.empty = null;
    });
    expect(out).toBe(
      '---\ntitle: Hi\ntags:\n  - a\n  - b\nrating: 5\ndone: true\nrelated: "[[Other]]"\nempty:\n---\nBody text\n',
    );
  });

  test("adds a block when there is none", () => {
    expect(processFrontMatter("Body", (p) => void (p.status = "draft"))).toBe(
      "---\nstatus: draft\n---\nBody",
    );
  });

  test("removing the last property removes the block", () => {
    expect(processFrontMatter("---\na: 1\n---\nBody", (p) => void delete p.a)).toBe("Body");
  });

  test("invalid YAML is never overwritten", () => {
    expect(processFrontMatter("---\na: [\n---\nBody", (p) => void (p.b = 1))).toBeNull();
  });

  test("keeps CRLF line endings", () => {
    expect(processFrontMatter("---\r\na: 1\r\n---\r\nBody", (p) => void (p.a = 2))).toBe(
      "---\r\na: 2\r\n---\r\nBody",
    );
  });

  test("empty block", () => {
    expect(getFrontMatterInfo("---\n---\nx")).toEqual({ exists: true, yaml: "", end: 8 });
  });
});

describe("types", () => {
  test("inferred from values", () => {
    expect(inferType(true)).toBe("checkbox");
    expect(inferType(3)).toBe("number");
    expect(inferType(["a"])).toBe("multitext");
    expect(inferType("2026-12-22")).toBe("date");
    expect(inferType("2026-12-22T10:30")).toBe("datetime");
    expect(inferType("hello")).toBe("text");
  });

  test("types.json and built-ins win", () => {
    expect(propertyType("tags", "x", {})).toBe("tags");
    expect(propertyType("score", "5", { score: "number" })).toBe("number");
    expect(propertyType("x", 5, { x: "bogus" })).toBe("number");
  });

  test("coercion when the type changes", () => {
    expect(coerceValue("a", "multitext")).toEqual(["a"]);
    expect(coerceValue(["a", "b"], "text")).toBe("a, b");
    expect(coerceValue("12", "number")).toBe(12);
    expect(coerceValue("x", "number")).toBeNull();
    expect(coerceValue("true", "checkbox")).toBe(true);
  });
});
