// Obsidian-flavoured Markdown syntax as @lezer/markdown extensions.
// This is the single source of truth for what counts as a link, tag, block id, etc.
// The editor, reading view, metadata cache and search all parse with `obsidianParser`.

import {
  Autolink,
  type BlockContext,
  type BlockParser,
  type DelimiterType,
  type Element,
  type InlineContext,
  type InlineParser,
  type LeafBlock,
  type Line,
  type MarkdownConfig,
  parser as commonmarkParser,
  Strikethrough,
  Table,
} from "@lezer/markdown";

const Punctuation = /[\p{S}\p{P}]/u;
const isSpace = (s: string) => /\s|^$/.test(s);

// Characters that end a tag. Letters, digits, marks, emoji, "_", "-" and "/" are allowed.
const TAG_STOP = /[\s!"#$%&'()*+,.:;<=>?@[\\\]^`{|}~\u2000-\u206F\u2E00-\u2E7F\u3000-\u303F]/;

/** Find the end of a tag body starting at `from` in `text`. */
export function tagBodyEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && !TAG_STOP.test(text[i]!)) i++;
  return i;
}

/** A tag body is valid if it is not empty and not purely numeric. */
export function isValidTagBody(body: string): boolean {
  return body.length > 0 && !/^[0-9/]+$/.test(body);
}

// ---------- Wikilinks and embeds ----------

function findWikilinkClose(cx: InlineContext, open: number): number {
  for (let i = open; i < cx.end - 1; i++) {
    const c = cx.char(i);
    if (c === 10) return -1;
    if (c === 93 && cx.char(i + 1) === 93) return i;
  }
  return -1;
}

const WikilinkParser: InlineParser = {
  name: "Wikilink",
  before: "Link",
  parse(cx, next, pos) {
    const start = pos;
    let embed = false;
    if (next === 33 /* ! */) {
      if (cx.char(pos + 1) !== 91 || cx.char(pos + 2) !== 91) return -1;
      embed = true;
      pos += 1;
    } else if (next !== 91 || cx.char(pos + 1) !== 91) {
      return -1;
    }
    const open = pos + 2;
    const close = findWikilinkClose(cx, open);
    if (close <= open) return -1;
    const inner = cx.slice(open, close);
    if (inner.trim() === "") return -1;

    const children: Element[] = [cx.elt("WikilinkMark", start, open)];
    // Alias separator: "|" or "\|" (needed inside tables).
    const pipe = inner.search(/\\?\|/);
    if (pipe >= 0) {
      const pipeLen = inner[pipe] === "\\" ? 2 : 1;
      children.push(cx.elt("WikilinkTarget", open, open + pipe));
      children.push(cx.elt("WikilinkPipe", open + pipe, open + pipe + pipeLen));
      if (open + pipe + pipeLen < close) {
        children.push(cx.elt("WikilinkAlias", open + pipe + pipeLen, close));
      }
    } else {
      children.push(cx.elt("WikilinkTarget", open, close));
    }
    children.push(cx.elt("WikilinkMark", close, close + 2));
    return cx.addElement(cx.elt(embed ? "Embed" : "Wikilink", start, close + 2, children));
  },
};

// ---------- Tags ----------

const TagParser: InlineParser = {
  name: "Tag",
  parse(cx, next, pos) {
    if (next !== 35 /* # */) return -1;
    if (!isSpace(cx.slice(pos - 1, pos))) return -1;
    const rest = cx.slice(pos + 1, cx.end);
    const len = tagBodyEnd(rest, 0);
    const body = rest.slice(0, len);
    if (!isValidTagBody(body)) return -1;
    return cx.addElement(cx.elt("Tag", pos, pos + 1 + len, [cx.elt("TagMark", pos, pos + 1)]));
  },
};

// ---------- Highlight ==text== ----------

const HighlightDelim: DelimiterType = { resolve: "Highlight", mark: "HighlightMark" };

const HighlightParser: InlineParser = {
  name: "Highlight",
  after: "Emphasis",
  parse(cx, next, pos) {
    if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
    const before = cx.slice(pos - 1, pos);
    const after = cx.slice(pos + 2, pos + 3);
    const sBefore = isSpace(before);
    const sAfter = isSpace(after);
    const pBefore = Punctuation.test(before);
    const pAfter = Punctuation.test(after);
    return cx.addDelimiter(
      HighlightDelim,
      pos,
      pos + 2,
      !sAfter && (!pAfter || sBefore || pBefore),
      !sBefore && (!pBefore || sAfter || pAfter),
    );
  },
};

// ---------- Comments %%...%% ----------

const InlineCommentParser: InlineParser = {
  name: "Comment",
  before: "Escape",
  parse(cx, next, pos) {
    if (next !== 37 || cx.char(pos + 1) !== 37) return -1;
    const text = cx.slice(pos + 2, cx.end);
    const close = text.indexOf("%%");
    if (close < 0) {
      // Unclosed: comments out the rest of this block, as in Obsidian.
      return cx.addElement(cx.elt("Comment", pos, cx.end, [cx.elt("CommentMark", pos, pos + 2)]));
    }
    const end = pos + 2 + close + 2;
    return cx.addElement(
      cx.elt("Comment", pos, end, [
        cx.elt("CommentMark", pos, pos + 2),
        cx.elt("CommentMark", end - 2, end),
      ]),
    );
  },
};

type Ctx = BlockContext & { input: { read(from: number, to: number): string; length: number } };

/**
 * Eager multi-line block delimited by a marker such as "%%" or "$$".
 * Starts on a line beginning with the marker and ends at the line containing the next marker.
 * If never closed, it runs to the end of the document (Obsidian behaviour for comments).
 */
function delimitedBlock(
  name: string,
  markName: string,
  marker: string,
  cx: BlockContext,
  line: Line,
): boolean {
  if (!line.text.startsWith(marker, line.pos)) return false;
  const from = cx.lineStart + line.pos;
  const firstRest = line.text.slice(line.pos + marker.length);
  const marks: Element[] = [cx.elt(markName, from, from + marker.length)];

  const sameLine = firstRest.indexOf(marker);
  if (sameLine >= 0) {
    // Single-line form only counts as a block if nothing follows the closing marker.
    if (firstRest.slice(sameLine + marker.length).trim() !== "") return false;
    const closeFrom = from + marker.length + sameLine;
    marks.push(cx.elt(markName, closeFrom, closeFrom + marker.length));
    const end = closeFrom + marker.length;
    cx.nextLine();
    cx.addElement(cx.elt(name, from, end, marks));
    return true;
  }

  let end = cx.lineStart + line.text.length;
  while (cx.nextLine()) {
    const idx = line.text.indexOf(marker, line.basePos);
    if (idx >= 0) {
      const closeFrom = cx.lineStart + idx;
      marks.push(cx.elt(markName, closeFrom, closeFrom + marker.length));
      end = cx.lineStart + line.text.length;
      cx.nextLine();
      cx.addElement(cx.elt(name, from, end, marks));
      return true;
    }
    end = cx.lineStart + line.text.length;
  }
  cx.addElement(cx.elt(name, from, end, marks));
  return true;
}

const CommentBlockParser: BlockParser = {
  name: "CommentBlock",
  before: "FencedCode",
  parse: (cx, line) => delimitedBlock("CommentBlock", "CommentMark", "%%", cx, line),
};

// ---------- Math ----------

const BlockMathParser: BlockParser = {
  name: "BlockMath",
  before: "FencedCode",
  parse: (cx, line) => delimitedBlock("BlockMath", "MathMark", "$$", cx, line),
};

const InlineMathParser: InlineParser = {
  name: "InlineMath",
  after: "Escape",
  parse(cx, next, pos) {
    if (next !== 36 /* $ */) return -1;
    const after = cx.char(pos + 1);
    if (after === 36 || after === -1 || /\s/.test(String.fromCharCode(after))) return -1;
    for (let i = pos + 1; i < cx.end; i++) {
      const c = cx.char(i);
      if (c === 92 /* \ */) {
        i++;
        continue;
      }
      if (c === 36) {
        const prev = String.fromCharCode(cx.char(i - 1));
        const nextC = cx.char(i + 1);
        if (/\s/.test(prev)) return -1;
        if (nextC >= 48 && nextC <= 57) return -1;
        return cx.addElement(
          cx.elt("InlineMath", pos, i + 1, [
            cx.elt("MathMark", pos, pos + 1),
            cx.elt("MathMark", i, i + 1),
          ]),
        );
      }
    }
    return -1;
  },
};

// ---------- Block ids ^id ----------

const BlockIdParser: InlineParser = {
  name: "BlockId",
  parse(cx, next, pos) {
    if (next !== 94 /* ^ */) return -1;
    if (!isSpace(cx.slice(pos - 1, pos))) return -1;
    const rest = cx.slice(pos + 1, cx.end);
    const m = /^[A-Za-z0-9-]+/.exec(rest);
    if (!m) return -1;
    const end = pos + 1 + m[0].length;
    const tail = cx.slice(end, cx.end);
    const nl = tail.indexOf("\n");
    const lineRest = nl < 0 ? tail : tail.slice(0, nl);
    if (lineRest.trim() !== "") return -1;
    return cx.addElement(cx.elt("BlockId", pos, end, [cx.elt("BlockIdMark", pos, pos + 1)]));
  },
};

// ---------- Footnotes ----------

const FootnoteRefParser: InlineParser = {
  name: "FootnoteRef",
  before: "Link",
  parse(cx, next, pos) {
    if (next !== 91 || cx.char(pos + 1) !== 94) return -1;
    const m = /^\[\^([^\]\s]+)\]/.exec(cx.slice(pos, Math.min(cx.end, pos + 256)));
    if (!m) return -1;
    const end = pos + m[0].length;
    return cx.addElement(
      cx.elt("FootnoteRef", pos, end, [cx.elt("FootnoteLabel", pos + 2, end - 1)]),
    );
  },
};

const InlineFootnoteParser: InlineParser = {
  name: "InlineFootnote",
  before: "BlockId",
  parse(cx, next, pos) {
    if (next !== 94 || cx.char(pos + 1) !== 91) return -1;
    let depth = 0;
    for (let i = pos + 1; i < cx.end; i++) {
      const c = cx.char(i);
      if (c === 92) {
        i++;
        continue;
      }
      if (c === 91) depth++;
      else if (c === 93 && --depth === 0) {
        if (i === pos + 2) return -1;
        const content = cx.parser.parseInline(cx.slice(pos + 2, i), pos + 2);
        return cx.addElement(
          cx.elt("InlineFootnote", pos, i + 1, [
            cx.elt("FootnoteMark", pos, pos + 2),
            ...content,
            cx.elt("FootnoteMark", i, i + 1),
          ]),
        );
      }
    }
    return -1;
  },
};

const FOOTNOTE_DEF = /^\[\^([^\]\s]+)\]:[ \t]?/;

const FootnoteDefinitionParser: BlockParser = {
  name: "FootnoteDefinition",
  before: "LinkReference",
  parse(cx, line) {
    const text = line.text.slice(line.pos);
    const m = FOOTNOTE_DEF.exec(text);
    if (!m) return false;
    const from = cx.lineStart + line.pos;
    const labelEnd = from + 2 + m[1]!.length;
    const children: Element[] = [cx.elt("FootnoteLabel", from + 2, labelEnd)];
    const contentFrom = from + m[0].length;
    children.push(...cx.parser.parseInline(text.slice(m[0].length), contentFrom));
    let end = cx.lineStart + line.text.length;
    // Continuation lines must be indented.
    while (/^(?: {2,}|\t)\S/.test(cx.peekLine())) {
      cx.nextLine();
      const start = cx.lineStart + line.pos;
      children.push(...cx.parser.parseInline(line.text.slice(line.pos), start));
      end = cx.lineStart + line.text.length;
    }
    cx.nextLine();
    cx.addElement(cx.elt("FootnoteDefinition", from, end, children));
    return true;
  },
};

// ---------- Frontmatter ----------

const FrontmatterParser: BlockParser = {
  name: "Frontmatter",
  before: "FencedCode",
  parse(cx, line) {
    if (cx.lineStart !== 0 || line.text.trimEnd() !== "---") return false;
    const input = (cx as Ctx).input;
    const doc = input.read(0, input.length);
    const closeRe = /\n---[ \t]*(?=\n|$)/g;
    closeRe.lastIndex = 3;
    const close = closeRe.exec(doc);
    if (!close) return false;
    const closeFrom = close.index + 1;
    const children: Element[] = [cx.elt("FrontmatterMark", 0, 3)];
    if (closeFrom - 1 > 4) children.push(cx.elt("FrontmatterContent", 4, closeFrom - 1));
    children.push(cx.elt("FrontmatterMark", closeFrom, closeFrom + 3));
    const end = closeFrom + close[0].length - 1;
    while (cx.lineStart < closeFrom && cx.nextLine()) {
      /* skip */
    }
    cx.nextLine();
    cx.addElement(cx.elt("Frontmatter", 0, end, children));
    return true;
  },
};

// ---------- Tasks with any status character ----------

class TaskLeafParser {
  nextLine() {
    return false;
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    cx.addLeafElement(
      leaf,
      cx.elt("Task", leaf.start, leaf.start + leaf.content.length, [
        cx.elt("TaskMarker", leaf.start, leaf.start + 3),
        ...cx.parser.parseInline(leaf.content.slice(3), leaf.start + 3),
      ]),
    );
    return true;
  }
}

const TaskListParser: BlockParser = {
  name: "TaskList",
  after: "SetextHeading",
  leaf(cx, leaf) {
    return /^\[[^\]\n]\](?:[ \t]|$)/.test(leaf.content) && cx.parentType().name === "ListItem"
      ? new TaskLeafParser()
      : null;
  },
};

// ---------- Assemble ----------

export const ObsidianMarkdown: MarkdownConfig = {
  defineNodes: [
    { name: "Frontmatter", block: true },
    "FrontmatterMark",
    "FrontmatterContent",
    "Wikilink",
    "Embed",
    "WikilinkMark",
    "WikilinkTarget",
    "WikilinkPipe",
    "WikilinkAlias",
    "Tag",
    "TagMark",
    "Highlight",
    "HighlightMark",
    "Comment",
    "CommentMark",
    { name: "CommentBlock", block: true },
    "InlineMath",
    "MathMark",
    { name: "BlockMath", block: true },
    "BlockId",
    "BlockIdMark",
    "FootnoteRef",
    "FootnoteLabel",
    "InlineFootnote",
    "FootnoteMark",
    { name: "FootnoteDefinition", block: true },
    { name: "Task", block: true },
    "TaskMarker",
  ],
  parseBlock: [
    FrontmatterParser,
    CommentBlockParser,
    BlockMathParser,
    FootnoteDefinitionParser,
    TaskListParser,
  ],
  parseInline: [
    InlineCommentParser,
    InlineMathParser,
    WikilinkParser,
    FootnoteRefParser,
    HighlightParser,
    BlockIdParser,
    InlineFootnoteParser,
    TagParser,
  ],
};

export const obsidianExtensions = [Table, Strikethrough, Autolink, ObsidianMarkdown];

export const obsidianParser = commonmarkParser.configure(obsidianExtensions);
