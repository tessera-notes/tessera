// Extract Obsidian-style CachedMetadata from a note's text.

import type { SyntaxNode, Tree } from "@lezer/common";
import { parse as parseYaml } from "yaml";
import { defaultDisplayText, isExternalUrl, markdownUrlToLinktext } from "./linktext";
import { LineIndex } from "./position";
import { obsidianParser } from "./syntax";
import type {
  BlockCache,
  CachedMetadata,
  FrontmatterLinkCache,
  HeadingCache,
  ListItemCache,
  Pos,
  ReferenceCache,
  SectionCache,
  TagCache,
  FootnoteCache,
} from "./types";

/** Nodes whose contents never produce links, tags, etc. */
const OPAQUE = new Set([
  "InlineCode",
  "FencedCode",
  "CodeBlock",
  "Comment",
  "CommentBlock",
  "InlineMath",
  "BlockMath",
  "HTMLBlock",
  "HTMLTag",
  "Frontmatter",
  "URL",
  "Autolink",
]);

const CALLOUT_RE = /^\s*\[!([^\]]+)\]/;

export function parseMarkdown(text: string): Tree {
  return obsidianParser.parse(text);
}

function sectionType(node: SyntaxNode, text: string): string | null {
  const name = node.name;
  if (name === "Paragraph") return "paragraph";
  if (name.startsWith("ATXHeading") || name.startsWith("SetextHeading")) return "heading";
  if (name === "BulletList" || name === "OrderedList") return "list";
  if (name === "Blockquote") {
    return isCallout(node, text) ? "callout" : "blockquote";
  }
  if (name === "FencedCode" || name === "CodeBlock") return "code";
  if (name === "Table") return "table";
  if (name === "HorizontalRule") return "thematicBreak";
  if (name === "Frontmatter") return "yaml";
  if (name === "CommentBlock") return "comment";
  if (name === "BlockMath") return "math";
  if (name === "HTMLBlock") return "html";
  if (name === "FootnoteDefinition") return "footnoteDefinition";
  if (name === "LinkReference") return "definition";
  return null;
}

/** A blockquote is a callout when its first line starts with [!type]. */
export function isCallout(node: SyntaxNode, text: string): boolean {
  const first = node.getChild("Paragraph");
  if (!first) return false;
  return CALLOUT_RE.test(text.slice(first.from, first.to));
}

function headingText(node: SyntaxNode, text: string): string {
  const raw = text.slice(node.from, node.to);
  if (node.name.startsWith("ATXHeading")) {
    return raw
      .replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "")
      .replace(/[ \t]+#+[ \t]*$/, "")
      .replace(/^#+[ \t]*$/, "")
      .trim();
  }
  // Setext: drop the underline.
  return raw.replace(/\n[ \t]*[=-]+[ \t]*$/, "").trim();
}

function wikiReference(node: SyntaxNode, text: string, lines: LineIndex): ReferenceCache {
  const target = node.getChild("WikilinkTarget");
  const alias = node.getChild("WikilinkAlias");
  const link = target ? text.slice(target.from, target.to).trim() : "";
  const ref: ReferenceCache = {
    link,
    original: text.slice(node.from, node.to),
    position: lines.pos(node.from, node.to),
  };
  ref.displayText = alias ? text.slice(alias.from, alias.to) : defaultDisplayText(link);
  return ref;
}

function markdownReference(
  node: SyntaxNode,
  text: string,
  lines: LineIndex,
): ReferenceCache | null {
  const url = node.getChild("URL");
  if (!url) return null;
  const dest = text.slice(url.from, url.to);
  if (isExternalUrl(dest)) return null;
  const marks = node.getChildren("LinkMark");
  const labelFrom = marks[0]?.to ?? node.from;
  const labelTo = marks[1]?.from ?? labelFrom;
  return {
    link: markdownUrlToLinktext(dest),
    original: text.slice(node.from, node.to),
    displayText: text.slice(labelFrom, labelTo),
    position: lines.pos(node.from, node.to),
  };
}

const WIKILINK_IN_STRING = /\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]/g;

function collectFrontmatterLinks(value: unknown, key: string, out: FrontmatterLinkCache[]): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(WIKILINK_IN_STRING)) {
      const link = m[1]!.trim();
      out.push({
        key,
        link,
        original: m[0],
        displayText: m[2] !== undefined ? m[2] : defaultDisplayText(link),
      });
    }
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => collectFrontmatterLinks(v, `${key}.${i}`, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) collectFrontmatterLinks(v, `${key}.${k}`, out);
  }
}

/** Parse note text into Obsidian-compatible metadata. */
export function extractMetadata(text: string, tree: Tree = parseMarkdown(text)): CachedMetadata {
  const lines = new LineIndex(text);
  const links: ReferenceCache[] = [];
  const embeds: ReferenceCache[] = [];
  const tags: TagCache[] = [];
  const headings: HeadingCache[] = [];
  const sections: SectionCache[] = [];
  const listItems: ListItemCache[] = [];
  const footnotes: FootnoteCache[] = [];
  const footnoteRefs: FootnoteCache[] = [];
  const blocks: Record<string, BlockCache> = {};
  const meta: CachedMetadata = {};

  // Top-level sections.
  const top = tree.topNode;
  for (let child = top.firstChild; child; child = child.nextSibling) {
    const type = sectionType(child, text);
    if (!type) continue;
    // A paragraph that is only "^id" names the previous section.
    if (type === "paragraph") {
      const only = /^\s*\^([A-Za-z0-9-]+)\s*$/.exec(text.slice(child.from, child.to));
      const prev = sections[sections.length - 1];
      if (only && prev && prev.type !== "paragraph" && prev.type !== "heading") {
        prev.id = only[1];
        blocks[only[1]!] = { id: only[1]!, position: prev.position };
        continue;
      }
    }
    sections.push({ type, position: lines.pos(child.from, child.to) });
  }

  const sectionAt = (offset: number) =>
    sections.find((s) => s.position.start.offset <= offset && offset <= s.position.end.offset);

  const walk = (node: SyntaxNode, listParent: number, listStart: number) => {
    const name = node.name;
    if (name === "Frontmatter") {
      handleFrontmatter(node);
      return;
    }
    if (OPAQUE.has(name)) return;

    switch (name) {
      case "Wikilink":
        links.push(wikiReference(node, text, lines));
        return;
      case "Embed":
        embeds.push(wikiReference(node, text, lines));
        return;
      case "Link": {
        const ref = markdownReference(node, text, lines);
        if (ref) links.push(ref);
        break;
      }
      case "Image": {
        const ref = markdownReference(node, text, lines);
        if (ref) embeds.push(ref);
        break;
      }
      case "Tag":
        tags.push({ tag: text.slice(node.from, node.to), position: lines.pos(node.from, node.to) });
        return;
      case "FootnoteRef": {
        const label = node.getChild("FootnoteLabel");
        if (label) {
          footnoteRefs.push({
            id: text.slice(label.from, label.to),
            position: lines.pos(node.from, node.to),
          });
        }
        return;
      }
      case "FootnoteDefinition": {
        const label = node.getChild("FootnoteLabel");
        if (label) {
          footnotes.push({
            id: text.slice(label.from, label.to),
            position: lines.pos(node.from, node.to),
          });
        }
        break;
      }
      case "BlockId": {
        const id = text.slice(node.from + 1, node.to);
        const item = enclosing(node, "ListItem");
        if (item) {
          const li = listItems.find((l) => l.position.start.offset === item.from);
          if (li) li.id = id;
          blocks[id] = { id, position: lines.pos(item.from, item.to) };
        } else {
          const sec = sectionAt(node.from);
          if (sec) {
            sec.id = id;
            blocks[id] = { id, position: sec.position };
          }
        }
        return;
      }
      case "BulletList":
      case "OrderedList": {
        const startLine = listStart >= 0 ? listStart : lines.loc(node.from).line;
        for (let c = node.firstChild; c; c = c.nextSibling) walk(c, listParent, startLine);
        return;
      }
      case "ListItem": {
        const line = lines.loc(node.from).line;
        const task = node.getChild("Task");
        const item: ListItemCache = {
          parent: listParent >= 0 ? listParent : -listStart,
          position: lines.pos(node.from, node.to),
        };
        if (task) {
          const marker = task.getChild("TaskMarker");
          if (marker) item.task = text.charAt(marker.from + 1);
        }
        listItems.push(item);
        for (let c = node.firstChild; c; c = c.nextSibling) walk(c, line, listStart);
        return;
      }
      default:
        if (name.startsWith("ATXHeading") || name.startsWith("SetextHeading")) {
          headings.push({
            heading: headingText(node, text),
            level: Number(name.slice(-1)),
            position: lines.pos(node.from, node.to),
          });
        }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c, listParent, listStart);
  };

  const handleFrontmatter = (node: SyntaxNode) => {
    meta.frontmatterPosition = lines.pos(node.from, node.to);
    const content = node.getChild("FrontmatterContent");
    if (!content) return;
    try {
      const data = parseYaml(text.slice(content.from, content.to));
      if (data && typeof data === "object" && !Array.isArray(data)) {
        meta.frontmatter = data as Record<string, unknown>;
        const fl: FrontmatterLinkCache[] = [];
        for (const [k, v] of Object.entries(data)) collectFrontmatterLinks(v, k, fl);
        if (fl.length) meta.frontmatterLinks = fl;
      }
    } catch {
      // Invalid YAML: Obsidian shows it as-is and indexes no properties.
    }
  };

  walk(top, -1, -1);

  if (links.length) meta.links = links;
  if (embeds.length) meta.embeds = embeds;
  if (tags.length) meta.tags = tags;
  if (headings.length) meta.headings = headings;
  if (sections.length) meta.sections = sections;
  if (listItems.length) meta.listItems = listItems;
  if (footnotes.length) meta.footnotes = footnotes;
  if (footnoteRefs.length) meta.footnoteRefs = footnoteRefs;
  if (Object.keys(blocks).length) meta.blocks = blocks;
  return meta;
}

function enclosing(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let p = node.parent; p; p = p.parent) if (p.name === name) return p;
  return null;
}

/** All tags of a note: body tags plus frontmatter `tags` / `tag`, each with "#". */
export function getAllTags(cache: CachedMetadata): string[] {
  const out: string[] = [];
  const fm = cache.frontmatter;
  if (fm) {
    for (const key of ["tags", "tag"]) {
      const v = fm[key];
      const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : [];
      for (const t of list) {
        if (typeof t !== "string" || t.trim() === "") continue;
        const s = t.trim();
        out.push(s.startsWith("#") ? s : `#${s}`);
      }
    }
  }
  for (const t of cache.tags ?? []) out.push(t.tag);
  return out;
}

export type { Pos };
