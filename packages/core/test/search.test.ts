import { extractMetadata } from "@tessera-notes/markdown";
import { describe, expect, test } from "vitest";
import { matchDocument, parseQuery, type SearchDoc } from "../src/search";

function doc(path: string, content: string): SearchDoc {
  return {
    path,
    name: path.split("/").pop()!.replace(/\.md$/, ""),
    content,
    meta: extractMetadata(content),
  };
}

const docs = [
  doc(
    "Projects/Apple pie.md",
    "---\nstatus: done\nrating: 5\ntags: [food]\n---\nApples and cinnamon.\n\n- [ ] buy flour\n- [x] peel apples\n\n# Notes\nBake at 180.",
  ),
  doc("Daily/2026-12-22.md", "Met Alice about the Apple launch. #work/meeting\n\nAlice said hi."),
  doc("Recipes/Bread.md", "Flour, water, salt. No apples here? Yes apples.\n#food"),
];

const search = (q: string) => {
  const node = parseQuery(q);
  if (!node) return [];
  return docs.filter((d) => matchDocument(node, d)).map((d) => d.path);
};

describe("parsing", () => {
  test("words, phrases, OR, negation, groups", () => {
    expect(parseQuery('a "b c" OR -(d e)')).toEqual({
      type: "or",
      items: [
        {
          type: "and",
          items: [
            { type: "term", text: "a", exact: false },
            { type: "term", text: "b c", exact: true },
          ],
        },
        {
          type: "not",
          item: {
            type: "and",
            items: [
              { type: "term", text: "d", exact: false },
              { type: "term", text: "e", exact: false },
            ],
          },
        },
      ],
    });
  });

  test("operators and properties", () => {
    expect(parseQuery("file:bread [status:done]")).toEqual({
      type: "and",
      items: [
        { type: "op", op: "file", item: { type: "term", text: "bread", exact: false } },
        { type: "prop", name: "status", value: { type: "term", text: "done", exact: false } },
      ],
    });
  });

  test("unknown operators are plain words", () => {
    expect(parseQuery("http://x")).toEqual({ type: "term", text: "http://x", exact: false });
  });
});

describe("matching", () => {
  test("plain terms match content and file name, case-insensitive", () => {
    expect(search("apple")).toEqual([
      "Projects/Apple pie.md",
      "Daily/2026-12-22.md",
      "Recipes/Bread.md",
    ]);
    expect(search("bread")).toEqual(["Recipes/Bread.md"]);
  });

  test("AND, OR, negation", () => {
    expect(search("alice launch")).toEqual(["Daily/2026-12-22.md"]);
    expect(search("cinnamon OR salt")).toEqual(["Projects/Apple pie.md", "Recipes/Bread.md"]);
    expect(search("apples -flour")).toEqual([]);
    expect(search("apple -alice")).toEqual(["Projects/Apple pie.md", "Recipes/Bread.md"]);
  });

  test("exact phrase", () => {
    expect(search('"Alice said"')).toEqual(["Daily/2026-12-22.md"]);
    expect(search('"said Alice"')).toEqual([]);
  });

  test("file:, path:, content:", () => {
    expect(search("file:pie")).toEqual(["Projects/Apple pie.md"]);
    expect(search("path:Daily")).toEqual(["Daily/2026-12-22.md"]);
    expect(search("content:bread")).toEqual([]);
  });

  test("tag: matches nested tags and frontmatter tags", () => {
    expect(search("tag:#work")).toEqual(["Daily/2026-12-22.md"]);
    expect(search("tag:food")).toEqual(["Projects/Apple pie.md", "Recipes/Bread.md"]);
    expect(search("tag:#work/meeting")).toEqual(["Daily/2026-12-22.md"]);
    expect(search("tag:#wor")).toEqual([]);
  });

  test("line: and section:", () => {
    expect(search("line:(alice launch)")).toEqual(["Daily/2026-12-22.md"]);
    expect(search("line:(alice hi launch)")).toEqual([]);
    expect(search("section:(bake notes)")).toEqual(["Projects/Apple pie.md"]);
    expect(search("section:(cinnamon bake)")).toEqual([]);
  });

  test("tasks", () => {
    expect(search("task:flour")).toEqual(["Projects/Apple pie.md"]);
    expect(search("task-todo:flour")).toEqual(["Projects/Apple pie.md"]);
    expect(search("task-done:flour")).toEqual([]);
    expect(search("task-done:peel")).toEqual(["Projects/Apple pie.md"]);
  });

  test("regex and case", () => {
    expect(search("/\\d{3}/")).toEqual(["Projects/Apple pie.md", "Daily/2026-12-22.md"]);
    expect(search("match-case:Apple")).toEqual(["Projects/Apple pie.md", "Daily/2026-12-22.md"]);
    expect(search("match-case:apples")).toEqual(["Projects/Apple pie.md", "Recipes/Bread.md"]);
    expect(search("/[(/")).toEqual([]);
  });

  test("properties", () => {
    expect(search("[status]")).toEqual(["Projects/Apple pie.md"]);
    expect(search("[status:done]")).toEqual(["Projects/Apple pie.md"]);
    expect(search("[status:todo]")).toEqual([]);
    expect(search("[rating:5]")).toEqual(["Projects/Apple pie.md"]);
    expect(search("[tags:food]")).toEqual(["Projects/Apple pie.md"]);
  });

  test("match ranges for highlighting", () => {
    const m = matchDocument(parseQuery("alice")!, docs[1]!)!;
    expect(m.content).toEqual([
      [4, 9],
      [49, 54],
    ]);
  });
});

describe("case-sensitive search for the whole query (the search pane's Aa toggle)", () => {
  const doc: SearchDoc = { path: "N.md", name: "N", content: "Alpha beta\nalpha Beta", meta: null };
  test("applies to every term, not only the first", () => {
    const q = parseQuery("Alpha beta")!;
    expect(matchDocument(q, doc, { caseSensitive: true })?.content).toEqual([[0, 5], [6, 10]]);
    expect(matchDocument(parseQuery("alpha BETA")!, doc, { caseSensitive: true })).toBeNull();
  });
  test("stays case-insensitive by default", () => {
    expect(matchDocument(parseQuery("alpha BETA")!, doc)).not.toBeNull();
  });
});
