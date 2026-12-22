import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { propertySource, tagSource } from "../src/autocomplete";
import { editorHost, nullHost } from "../src/host";
import { obsidianMarkdown } from "../src/language";

const host = {
  ...nullHost,
  suggestTags: (q: string) => ["project", "projects/alpha", "todo"].filter((t) => t.startsWith(q)),
  suggestPropertyNames: (q: string) => ["status", "tags", "rating"].filter((t) => t.startsWith(q)),
  suggestPropertyValues: (name: string, q: string) =>
    (name === "status" ? ["done", "draft"] : name === "tags" ? ["food", "fun"] : []).filter((v) =>
      v.startsWith(q),
    ),
};

function ctx(doc: string) {
  const pos = doc.indexOf("|");
  const text = doc.replace("|", "");
  const state = EditorState.create({
    doc: text,
    extensions: [obsidianMarkdown(), editorHost.of(host)],
  });
  ensureSyntaxTree(state, state.doc.length, 1000);
  return new CompletionContext(state, pos, false);
}

const labels = (r: { options: readonly { label: string }[] } | null) =>
  r?.options.map((o) => o.label) ?? null;

test("tags", () => {
  expect(labels(tagSource(ctx("text #pro|")))).toEqual(["project", "projects/alpha"]);
  expect(labels(tagSource(ctx("a#pro|")))).toBeNull();
  expect(labels(tagSource(ctx("`#pro|`")))).toBeNull();
  expect(labels(tagSource(ctx("```\n#pro|\n```")))).toBeNull();
});

test("property names and values in frontmatter only", () => {
  expect(labels(propertySource(ctx("---\nsta|\n---\n")))).toEqual(["status"]);
  expect(labels(propertySource(ctx("---\nstatus: d|\n---\n")))).toEqual(["done", "draft"]);
  expect(labels(propertySource(ctx("---\ntags:\n  - f|\n---\n")))).toEqual(["food", "fun"]);
  expect(labels(propertySource(ctx("sta|\n")))).toBeNull();
});

test("slash commands", async () => {
  const { slashSource } = await import("../src/autocomplete");
  const h = {
    ...host,
    slashCommands: (q: string) =>
      [{ id: "x", name: "Insert template" }].filter((c) => c.name.toLowerCase().includes(q)),
  };
  const mk = (doc: string) => {
    const pos = doc.indexOf("|");
    const state = EditorState.create({
      doc: doc.replace("|", ""),
      extensions: [obsidianMarkdown(), editorHost.of(h)],
    });
    ensureSyntaxTree(state, state.doc.length, 1000);
    return new CompletionContext(state, pos, false);
  };
  expect(labels(slashSource(mk("/temp|")))).toEqual(["Insert template"]);
  expect(labels(slashSource(mk("text /temp|")))).toEqual(["Insert template"]);
  expect(labels(slashSource(mk("a/temp|")))).toBeNull();
  expect(labels(slashSource(mk("`/temp|`")))).toBeNull();
});
