// Gives editor text the same CSS classes Obsidian's editor uses (cm-header, cm-hmd-internal-link,
// HyperMD-list-line...), so community themes and CSS snippets style Tessera the same way.

import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { tags as t, tagHighlighter } from "@lezer/highlight";
import { syntaxHighlighting } from "@codemirror/language";
import type { SyntaxNodeRef } from "@lezer/common";

interface Mark {
  from: number;
  to: number;
  cls: string;
}

const markCache = new Map<string, Decoration>();
const mark = (cls: string) => {
  let d = markCache.get(cls);
  if (!d) markCache.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};
const lineCache = new Map<string, Decoration>();
const line = (cls: string, attrs?: Record<string, string>) => {
  const key = cls + JSON.stringify(attrs ?? {});
  let d = lineCache.get(key);
  if (!d) lineCache.set(key, (d = Decoration.line({ class: cls, attributes: attrs })));
  return d;
};

function depth(node: SyntaxNodeRef, name: string | string[]): number {
  const names = Array.isArray(name) ? name : [name];
  let n = 0;
  for (let p = node.node.parent; p; p = p.parent) if (names.includes(p.name)) n++;
  return n;
}

/** Collect mark and line classes for one range of the document. */
export function obsidianClassesFor(view: EditorView, from: number, to: number) {
  const marks: Mark[] = [];
  const lines = new Map<number, { cls: Set<string>; attrs: Record<string, string> }>();
  const doc = view.state.doc;
  const addLine = (pos: number, cls: string, attrs?: Record<string, string>) => {
    const ln = doc.lineAt(pos).from;
    let e = lines.get(ln);
    if (!e) lines.set(ln, (e = { cls: new Set(), attrs: {} }));
    for (const c of cls.split(" ")) e.cls.add(c);
    if (attrs) Object.assign(e.attrs, attrs);
  };
  const addLines = (a: number, b: number, cls: string) => {
    for (let pos = a; pos <= b;) {
      const l = doc.lineAt(pos);
      addLine(l.from, cls);
      pos = l.to + 1;
    }
  };
  const add = (a: number, b: number, cls: string) => {
    if (b > a) marks.push({ from: a, to: b, cls });
  };

  syntaxTree(view.state).iterate({
    from,
    to,
    enter(node) {
      const name = node.name;
      const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (h) {
        add(node.from, node.to, `cm-header cm-header-${h[1]}`);
        addLine(node.from, `HyperMD-header HyperMD-header-${h[1]}`);
        return;
      }
      switch (name) {
        case "HeaderMark": {
          const lvl = /\d$/.exec(node.node.parent?.name ?? "")?.[0] ?? "1";
          add(node.from, node.to, `cm-formatting cm-formatting-header cm-formatting-header-${lvl}`);
          return;
        }
        case "Emphasis":
          add(node.from, node.to, "cm-em");
          return;
        case "StrongEmphasis":
          add(node.from, node.to, "cm-strong");
          return;
        case "EmphasisMark": {
          const strong = node.to - node.from === 2;
          add(node.from, node.to, `cm-formatting cm-formatting-${strong ? "strong" : "em"}`);
          return;
        }
        case "Strikethrough":
          add(node.from, node.to, "cm-strikethrough");
          return;
        case "StrikethroughMark":
          add(node.from, node.to, "cm-formatting cm-formatting-strikethrough");
          return;
        case "Highlight":
          add(node.from, node.to, "cm-highlight");
          return;
        case "HighlightMark":
          add(node.from, node.to, "cm-formatting cm-formatting-highlight");
          return;
        case "InlineCode":
          add(node.from, node.to, "cm-inline-code");
          return;
        case "CodeMark":
          if (node.node.parent?.name === "InlineCode") {
            add(node.from, node.to, "cm-formatting cm-formatting-code");
          } else {
            add(node.from, node.to, "cm-formatting cm-formatting-code-block");
          }
          return;
        case "FencedCode":
        case "CodeBlock": {
          const first = doc.lineAt(node.from).number;
          const last = doc.lineAt(node.to).number;
          for (let n = first; n <= last; n++) {
            const l = doc.line(n);
            let cls = "HyperMD-codeblock HyperMD-codeblock-bg";
            if (n === first && name === "FencedCode")
              cls += " HyperMD-codeblock-begin HyperMD-codeblock-begin-bg";
            if (n === last && name === "FencedCode")
              cls += " HyperMD-codeblock-end HyperMD-codeblock-end-bg";
            addLine(l.from, cls);
          }
          add(node.from, node.to, "cm-hmd-codeblock");
          return;
        }
        case "Wikilink":
        case "Embed":
          if (name === "Embed") add(node.from, node.from + 1, "cm-formatting cm-formatting-embed");
          return;
        case "WikilinkMark": {
          const start = node.node.prevSibling === null;
          add(
            node.from,
            node.to,
            `cm-formatting-link cm-formatting-link-${start ? "start" : "end"}`,
          );
          return;
        }
        case "WikilinkTarget":
          add(node.from, node.to, "cm-hmd-internal-link");
          return;
        case "WikilinkPipe":
          add(node.from, node.to, "cm-hmd-internal-link cm-link-alias-pipe");
          return;
        case "WikilinkAlias":
          add(node.from, node.to, "cm-hmd-internal-link cm-link-alias");
          return;
        case "Link":
        case "Image":
          add(node.from, node.to, "cm-link");
          return;
        case "LinkMark":
          add(node.from, node.to, "cm-formatting cm-formatting-link");
          return;
        case "URL":
          add(
            node.from,
            node.to,
            node.node.parent?.name === "Link" || node.node.parent?.name === "Image"
              ? "cm-string cm-url"
              : "cm-url",
          );
          return;
        case "Tag":
          add(
            node.from,
            node.from + 1,
            "cm-formatting cm-formatting-hashtag cm-hashtag cm-hashtag-begin cm-meta",
          );
          add(node.from + 1, node.to, "cm-hashtag cm-hashtag-end cm-meta");
          return false;
        case "Comment":
        case "CommentBlock":
          add(node.from, node.to, "cm-comment");
          return false;
        case "InlineMath":
        case "BlockMath":
          add(node.from, node.to, "cm-math");
          if (name === "BlockMath") addLines(node.from, node.to, "HyperMD-math");
          return;
        case "MathMark":
          add(node.from, node.to, "cm-formatting cm-formatting-math cm-formatting-math-begin");
          return;
        case "BlockId":
          add(node.from, node.to, "cm-blockid");
          return false;
        case "FootnoteRef":
        case "FootnoteLabel":
          add(node.from, node.to, "cm-footref");
          return;
        case "FootnoteDefinition":
          addLine(node.from, "HyperMD-footnote");
          return;
        case "Frontmatter":
          addLines(node.from, node.to, "HyperMD-frontmatter");
          add(node.from, node.to, "cm-hmd-frontmatter");
          return false;
        case "Blockquote": {
          const d = depth(node, "Blockquote") + 1;
          addLines(node.from, node.to, `HyperMD-quote HyperMD-quote-${d}`);
          add(node.from, node.to, `cm-quote cm-quote-${d}`);
          return;
        }
        case "QuoteMark":
          add(node.from, node.to, "cm-formatting cm-formatting-quote");
          return;
        case "ListItem": {
          const d = depth(node, ["BulletList", "OrderedList"]);
          addLine(node.from, `HyperMD-list-line HyperMD-list-line-${d}`);
          add(node.from, node.to, `cm-list-${d}`);
          return;
        }
        case "ListMark": {
          const ordered = node.node.parent?.parent?.name === "OrderedList";
          add(
            node.from,
            node.to,
            `cm-formatting cm-formatting-list cm-formatting-list-${ordered ? "ol" : "ul"}`,
          );
          return;
        }
        case "TaskMarker": {
          const ch = doc.sliceString(node.from + 1, node.from + 2);
          addLine(node.from, "HyperMD-task-line", { "data-task": ch });
          add(node.from, node.to, "cm-formatting cm-formatting-task");
          return;
        }
        case "HorizontalRule":
          addLine(node.from, "HyperMD-hr");
          add(node.from, node.to, "cm-hr");
          return;
      }
      return;
    },
  });
  return { marks, lines };
}

function build(view: EditorView): DecorationSet {
  const all: { from: number; to: number; deco: Decoration }[] = [];
  for (const r of view.visibleRanges) {
    const { marks, lines } = obsidianClassesFor(view, r.from, r.to);
    for (const m of marks) all.push({ from: m.from, to: m.to, deco: mark(m.cls) });
    for (const [pos, e] of lines) {
      all.push({
        from: pos,
        to: pos,
        deco: line([...e.cls].join(" "), Object.keys(e.attrs).length ? e.attrs : undefined),
      });
    }
  }
  const seenLines = new Set<number>();
  const ranges = [];
  for (const d of all) {
    if (d.from === d.to) {
      if (seenLines.has(d.from)) continue;
      seenLines.add(d.from);
    }
    ranges.push(d.deco.range(d.from, d.to));
  }
  return Decoration.set(ranges, true);
}

const obsidianClassPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = build(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/** Classes for syntax inside fenced code blocks, named the way Obsidian themes expect. */
const codeHighlighter = tagHighlighter([
  { tag: t.keyword, class: "cm-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "cm-string" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "cm-number" },
  { tag: [t.lineComment, t.blockComment], class: "cm-comment" },
  { tag: [t.function(t.variableName), t.definition(t.variableName)], class: "cm-def" },
  { tag: t.variableName, class: "cm-variable" },
  { tag: [t.propertyName], class: "cm-property" },
  { tag: [t.typeName, t.className], class: "cm-type" },
  { tag: t.operator, class: "cm-operator" },
  { tag: [t.tagName], class: "cm-tag" },
  { tag: [t.attributeName], class: "cm-attribute" },
  { tag: [t.meta, t.processingInstruction], class: "cm-meta" },
  { tag: [t.bracket, t.punctuation], class: "cm-bracket" },
  { tag: t.standard(t.variableName), class: "cm-builtin" },
]);

export function obsidianClasses(): Extension {
  return [obsidianClassPlugin, syntaxHighlighting(codeHighlighter)];
}
