import { describe, expect, test } from "vitest";
import { extractMetadata, getAllTags, parseLinktext } from "../src/index";

const links = (t: string) => (extractMetadata(t).links ?? []).map((l) => l.link);
const tags = (t: string) => (extractMetadata(t).tags ?? []).map((l) => l.tag);

describe("wikilinks", () => {
  test("plain, alias, heading, block", () => {
    const m = extractMetadata("See [[Note]], [[Other|shown]], [[Doc#Part]] and [[Doc#^abc]].");
    expect(m.links?.map((l) => [l.link, l.displayText])).toEqual([
      ["Note", "Note"],
      ["Other", "shown"],
      ["Doc#Part", "Doc > Part"],
      ["Doc#^abc", "Doc > ^abc"],
    ]);
  });

  test("same-file heading link", () => {
    const m = extractMetadata("[[#Intro]]");
    expect(m.links?.[0]).toMatchObject({ link: "#Intro", displayText: "Intro" });
  });

  test("positions", () => {
    const m = extractMetadata("ab\nx [[Note]]");
    expect(m.links?.[0]?.position).toEqual({
      start: { line: 1, col: 2, offset: 5 },
      end: { line: 1, col: 10, offset: 13 },
    });
    expect(m.links?.[0]?.original).toBe("[[Note]]");
  });

  test("empty and unclosed are not links", () => {
    expect(links("[[]] and [[ ]] and [[open")).toEqual([]);
  });

  test("links do not span lines", () => {
    expect(links("[[a\nb]]")).toEqual([]);
  });

  test("escaped pipe inside a table cell", () => {
    const m = extractMetadata("| a | b |\n| - | - |\n| [[Note\\|alias]] | x |\n");
    expect(m.links?.[0]).toMatchObject({ link: "Note", displayText: "alias" });
  });

  test("ignored inside code, comments, math", () => {
    const t = [
      "`[[a]]`",
      "",
      "```",
      "[[b]]",
      "```",
      "",
      "%%[[c]]%%",
      "",
      "%%",
      "[[d]]",
      "%%",
      "",
      "$[[e]]$",
      "",
      "[[f]]",
    ].join("\n");
    expect(links(t)).toEqual(["f"]);
  });

  test("markdown links: internal only, decoded", () => {
    const m = extractMetadata("[A](My%20Note.md) [B](https://x.org) [C](<Other Note.md>)");
    expect(m.links?.map((l) => [l.link, l.displayText])).toEqual([
      ["My Note.md", "A"],
      ["Other Note.md", "C"],
    ]);
  });
});

describe("embeds", () => {
  test("wiki embeds with sizes and markdown images", () => {
    const m = extractMetadata("![[Note]] ![[img.png|300]] ![alt](pics/a.png) ![x](http://a/b.png)");
    expect(m.embeds?.map((e) => [e.link, e.displayText])).toEqual([
      ["Note", "Note"],
      ["img.png", "300"],
      ["pics/a.png", "alt"],
    ]);
    expect(m.links).toBeUndefined();
  });
});

describe("tags", () => {
  test("basic, nested, unicode", () => {
    expect(tags("#one #two/three #über_tag #a-b")).toEqual([
      "#one",
      "#two/three",
      "#über_tag",
      "#a-b",
    ]);
  });

  test("numbers alone are not tags, mixed are", () => {
    expect(tags("#123 #1a #2024/05")).toEqual(["#1a"]);
  });

  test("must follow whitespace or start", () => {
    expect(tags("a#b c #d")).toEqual(["#d"]);
  });

  test("punctuation ends a tag", () => {
    expect(tags("#tag, #end. (#paren)")).toEqual(["#tag", "#end"]);
  });

  test("heading is not a tag, tag in heading is", () => {
    expect(tags("# Title #intitle")).toEqual(["#intitle"]);
  });

  test("ignored in code and links", () => {
    expect(tags("`#no` [x](#anchor) #yes")).toEqual(["#yes"]);
  });

  test("frontmatter tags merged by getAllTags", () => {
    const m = extractMetadata("---\ntags: [a, '#b']\n---\nbody #c");
    expect(getAllTags(m)).toEqual(["#a", "#b", "#c"]);
    const m2 = extractMetadata("---\ntags: x y\n---\n");
    expect(getAllTags(m2)).toEqual(["#x", "#y"]);
  });
});

describe("headings", () => {
  test("atx and setext", () => {
    const m = extractMetadata("# One\n\n## Two ##\n\nThree\n=====\n\nFour\n---\n");
    expect(m.headings?.map((h) => [h.heading, h.level])).toEqual([
      ["One", 1],
      ["Two", 2],
      ["Three", 1],
      ["Four", 2],
    ]);
  });
});

describe("frontmatter", () => {
  test("parsed with position and links", () => {
    const m = extractMetadata(
      '---\ntitle: Hi\nrelated: "[[Other]]"\nlist:\n  - "[[A|a]]"\n---\nText',
    );
    expect(m.frontmatter).toEqual({ title: "Hi", related: "[[Other]]", list: ["[[A|a]]"] });
    expect(m.frontmatterPosition?.start.offset).toBe(0);
    expect(m.frontmatterPosition?.end.line).toBe(5);
    expect(m.frontmatterLinks).toEqual([
      { key: "related", link: "Other", original: "[[Other]]", displayText: "Other" },
      { key: "list.0", link: "A", original: "[[A|a]]", displayText: "a" },
    ]);
    expect(m.sections?.[0]?.type).toBe("yaml");
  });

  test("only at the very start and must be closed", () => {
    expect(extractMetadata("\n---\na: 1\n---\n").frontmatter).toBeUndefined();
    expect(extractMetadata("---\na: 1\n").frontmatter).toBeUndefined();
  });

  test("invalid yaml gives no frontmatter but keeps position", () => {
    const m = extractMetadata("---\na: [\n---\n");
    expect(m.frontmatter).toBeUndefined();
    expect(m.frontmatterPosition).toBeDefined();
  });

  test("empty frontmatter", () => {
    const m = extractMetadata("---\n---\nx");
    expect(m.frontmatterPosition).toBeDefined();
  });
});

describe("blocks and sections", () => {
  test("paragraph block id", () => {
    const m = extractMetadata("First para ^p1\n\nSecond");
    expect(m.blocks?.p1?.position.start.offset).toBe(0);
    expect(m.sections?.[0]).toMatchObject({ type: "paragraph", id: "p1" });
  });

  test("block id on its own line after a table names the table", () => {
    const m = extractMetadata("| a |\n| - |\n| 1 |\n\n^tbl\n");
    expect(m.sections?.map((s) => s.type)).toEqual(["table"]);
    expect(m.blocks?.tbl).toBeDefined();
  });

  test("list item block id", () => {
    const m = extractMetadata("- one\n- two ^li2\n");
    expect(m.blocks?.li2?.position.start.line).toBe(1);
    expect(m.listItems?.[1]?.id).toBe("li2");
  });

  test("caret not at end of line is not a block id", () => {
    expect(extractMetadata("a ^b c").blocks).toBeUndefined();
  });

  test("section types", () => {
    const t = [
      "# H",
      "",
      "> [!note] Title",
      "> body",
      "",
      "> quote",
      "",
      "```js",
      "x",
      "```",
      "",
      "$$",
      "x^2",
      "$$",
      "",
      "%%",
      "hidden",
      "%%",
      "",
      "---",
      "",
      "[^1]: note",
    ].join("\n");
    expect(extractMetadata(t).sections?.map((s) => s.type)).toEqual([
      "heading",
      "callout",
      "blockquote",
      "code",
      "math",
      "comment",
      "thematicBreak",
      "footnoteDefinition",
    ]);
  });
});

describe("lists and tasks", () => {
  test("parents and task status chars", () => {
    const m = extractMetadata("- [ ] a\n  - [x] b\n  - [?] c\n- d\n");
    expect(m.listItems?.map((l) => [l.parent, l.task])).toEqual([
      [-0, " "],
      [0, "x"],
      [0, "?"],
      [-0, undefined],
    ]);
  });

  test("top-level parent is negative list start line", () => {
    const m = extractMetadata("text\n\n- a\n- b\n");
    expect(m.listItems?.map((l) => l.parent)).toEqual([-2, -2]);
  });
});

describe("footnotes", () => {
  test("refs, definitions, inline", () => {
    const m = extractMetadata("Text[^1] and ^[inline [[L]]].\n\n[^1]: The note [[Def]]\n");
    expect(m.footnoteRefs?.map((f) => f.id)).toEqual(["1"]);
    expect(m.footnotes?.map((f) => f.id)).toEqual(["1"]);
    expect(m.links?.map((l) => l.link)).toEqual(["L", "Def"]);
  });
});

describe("other syntax does not break links", () => {
  test("highlight, strikethrough, callout content", () => {
    expect(links("==[[a]]== ~~[[b]]~~\n\n> [!tip]\n> [[c]]")).toEqual(["a", "b", "c"]);
  });
});

describe("parseLinktext", () => {
  test("splits path and subpath", () => {
    expect(parseLinktext("Folder/Note#H#Sub")).toEqual({ path: "Folder/Note", subpath: "#H#Sub" });
    expect(parseLinktext("Note")).toEqual({ path: "Note", subpath: "" });
  });
});

describe("edge cases", () => {
  test("unclosed block comment hides the rest of the note", () => {
    expect(links("[[a]]\n\n%%\n[[b]]\n\n[[c]]")).toEqual(["a"]);
  });

  test("dollar amounts are not math", () => {
    expect(links("costs $5 and $6 [[a]]")).toEqual(["a"]);
  });

  test("inline comment hides tags", () => {
    expect(tags("#a %%#b%% #c")).toEqual(["#a", "#c"]);
  });

  test("large note parses quickly", () => {
    const big = Array.from(
      { length: 5000 },
      (_, i) => `- item ${i} [[Note ${i}]] #tag${i % 50}`,
    ).join("\n");
    const t0 = performance.now();
    const m = extractMetadata(big);
    expect(m.links?.length).toBe(5000);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
