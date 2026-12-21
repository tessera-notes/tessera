// Reading view: render a note to HTML using the same parse as the editor and metadata cache.
// The output uses Obsidian's class names so themes style it the same way.
// Output must always go through a sanitizer before reaching the DOM (the renderer is privileged).

import type { SyntaxNode, Tree } from "@lezer/common";
import { defaultDisplayText, isExternalUrl, markdownUrlToLinktext } from "./linktext";
import { isCallout, parseMarkdown } from "./metadata";

export interface RenderOptions {
  /** Return false for links whose target does not exist, to mark them unresolved. */
  linkExists?: (linktext: string) => boolean;
  /** Obsidian's "strict line breaks" setting. Off by default: single newlines become <br>. */
  strictLineBreaks?: boolean;
}

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const SKIP = new Set([
  "BlockId",
  "Comment",
  "CommentBlock",
  "Frontmatter",
  "LinkReference",
  "EmphasisMark",
  "CodeMark",
  "LinkMark",
  "HeaderMark",
  "QuoteMark",
  "ListMark",
  "StrikethroughMark",
  "HighlightMark",
  "TableDelimiter",
  "TaskMarker",
  "WikilinkMark",
  "MathMark",
  "FootnoteMark",
]);

const CALLOUT_LINE = /^\s*\[!([^\]]+)\]([+-]?)[ \t]*(.*)$/;

interface Footnote {
  key: string;
  n: number;
  html: string | null;
}

class Renderer {
  private footnotes = new Map<string, Footnote>();
  private footnoteDefs = new Map<string, SyntaxNode>();
  private inlineCount = 0;

  constructor(
    private readonly text: string,
    private readonly opts: RenderOptions,
  ) {}

  render(tree: Tree): string {
    const top = tree.topNode;
    for (let c = top.firstChild; c; c = c.nextSibling) {
      if (c.name === "FootnoteDefinition") {
        const label = c.getChild("FootnoteLabel");
        if (label) this.footnoteDefs.set(this.slice(label), c);
      }
    }
    let out = "";
    for (let c = top.firstChild; c; c = c.nextSibling) out += this.block(c);
    return out + this.footnoteSection();
  }

  private slice(n: { from: number; to: number }) {
    return this.text.slice(n.from, n.to);
  }

  // ----- blocks -----

  private block(node: SyntaxNode): string {
    const name = node.name;
    if (SKIP.has(name) || name === "FootnoteDefinition") return "";
    if (name === "Paragraph") {
      if (/^\s*\^[A-Za-z0-9-]+\s*$/.test(this.slice(node))) return "";
      return `<p>${this.inline(node)}</p>`;
    }
    const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
    if (h) {
      const inner = this.inline(node, node.from, this.headingContentEnd(node)).trim();
      const plain = this.slice(node)
        .replace(/^ {0,3}#{1,6}[ \t]*/, "")
        .replace(/[ \t]+#+[ \t]*$/, "")
        .replace(/\n[ \t]*[=-]+[ \t]*$/, "")
        .trim();
      return `<h${h[1]} data-heading="${escapeHtml(plain)}" dir="auto">${inner}</h${h[1]}>`;
    }
    switch (name) {
      case "Blockquote":
        return isCallout(node, this.text) ? this.callout(node) : this.blockquote(node);
      case "BulletList":
        return `<ul>${this.children(node)}</ul>`;
      case "OrderedList": {
        const first = node.getChild("ListItem")?.getChild("ListMark");
        const start = first ? parseInt(this.slice(first), 10) : 1;
        return `<ol${start !== 1 ? ` start="${start}"` : ""}>${this.children(node)}</ol>`;
      }
      case "ListItem":
        return this.listItem(node);
      case "Task":
        return this.inline(node);
      case "FencedCode":
        return this.fencedCode(node);
      case "CodeBlock": {
        const code = this.slice(node)
          .split("\n")
          .map((l) => l.replace(/^(?: {4}|\t)/, ""))
          .join("\n");
        return `<pre><code>${escapeHtml(code)}</code></pre>`;
      }
      case "HorizontalRule":
        return "<hr>";
      case "HTMLBlock":
        return this.slice(node);
      case "Table":
        return this.table(node);
      case "BlockMath": {
        const tex = this.mathContent(node);
        return `<div class="math math-block" data-tex="${escapeHtml(tex)}">${escapeHtml(tex)}</div>`;
      }
      default:
        return this.children(node);
    }
  }

  private children(node: SyntaxNode): string {
    let out = "";
    for (let c = node.firstChild; c; c = c.nextSibling) out += this.block(c);
    return out;
  }

  private headingContentEnd(node: SyntaxNode): number {
    if (node.name.startsWith("Setext")) {
      const nl = this.text.lastIndexOf("\n", node.to - 1);
      return nl > node.from ? nl : node.to;
    }
    return node.to;
  }

  private blockquote(node: SyntaxNode): string {
    return `<blockquote>${this.children(node)}</blockquote>`;
  }

  private callout(node: SyntaxNode): string {
    const first = node.getChild("Paragraph")!;
    const para = this.slice(first);
    const nl = para.indexOf("\n");
    const firstLine = nl < 0 ? para : para.slice(0, nl);
    const m = CALLOUT_LINE.exec(firstLine)!;
    const type = m[1]!.trim().toLowerCase();
    const fold = m[2] ?? "";
    const titleFrom = first.from + firstLine.length - (m[3] ?? "").length;
    const titleTo = first.from + firstLine.length;
    const title =
      titleFrom < titleTo
        ? this.inline(first, titleFrom, titleTo)
        : escapeHtml(type.charAt(0).toUpperCase() + type.slice(1));

    let content = "";
    if (nl >= 0) {
      const restFrom = first.from + nl + 1;
      const rest = this.inline(first, restFrom, first.to).replace(/^\s+/, "");
      if (rest) content += `<p>${rest}</p>`;
    }
    for (let c = first.nextSibling; c; c = c.nextSibling) content += this.block(c);

    const cls = ["callout"];
    if (fold) cls.push("is-collapsible");
    if (fold === "-") cls.push("is-collapsed");
    return (
      `<div data-callout-metadata="" data-callout-fold="${fold}" data-callout="${escapeHtml(type)}" class="${cls.join(" ")}">` +
      `<div class="callout-title" dir="auto"><div class="callout-icon"></div>` +
      `<div class="callout-title-inner">${title}</div>` +
      (fold ? `<div class="callout-fold${fold === "-" ? " is-collapsed" : ""}"></div>` : "") +
      `</div>` +
      `<div class="callout-content">${content}</div></div>`
    );
  }

  private listItem(node: SyntaxNode): string {
    const task = node.getChild("Task");
    let attrs = "";
    let prefix = "";
    if (task) {
      const marker = task.getChild("TaskMarker");
      const ch = marker ? this.text.charAt(marker.from + 1) : " ";
      const checked = ch !== " ";
      attrs = ` data-task="${escapeHtml(ch)}" class="task-list-item${checked ? " is-checked" : ""}"`;
      prefix = `<input data-task="${escapeHtml(ch)}" type="checkbox" class="task-list-item-checkbox"${checked ? " checked" : ""}>`;
    }
    const blocks: SyntaxNode[] = [];
    for (let c = node.firstChild; c; c = c.nextSibling) if (c.name !== "ListMark") blocks.push(c);
    const tight = blocks.filter((b) => b.name === "Paragraph" || b.name === "Task").length <= 1;
    let body = "";
    for (const b of blocks) {
      if (tight && (b.name === "Paragraph" || b.name === "Task")) body += this.inline(b);
      else body += this.block(b);
    }
    return `<li dir="auto"${attrs}>${prefix}${body}</li>`;
  }

  private fencedCode(node: SyntaxNode): string {
    const info = node.getChild("CodeInfo");
    const lang = info ? this.slice(info).trim().split(/\s+/)[0]! : "";
    const marks = node.getChildren("CodeMark");
    const firstNl = this.text.indexOf("\n", node.from);
    const start = firstNl < 0 || firstNl >= node.to ? node.to : firstNl + 1;
    const close = marks.length > 1 ? marks[marks.length - 1]! : null;
    const end = close ? Math.max(start, this.text.lastIndexOf("\n", close.from - 1)) : node.to;
    const code = start < end ? this.text.slice(start, end) : "";
    if (lang === "mermaid") return `<pre class="mermaid">${escapeHtml(code)}</pre>`;
    const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    return `<pre${cls}><code${cls}>${escapeHtml(code)}</code></pre>`;
  }

  private mathContent(node: SyntaxNode): string {
    const marks = node.getChildren("MathMark");
    const from = marks[0]?.to ?? node.from;
    const to = marks.length > 1 ? marks[marks.length - 1]!.from : node.to;
    return this.text.slice(from, to).trim();
  }

  private table(node: SyntaxNode): string {
    const delimRow = this.text
      .slice(node.from, node.to)
      .split("\n")
      .find((l) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l));
    const aligns = (delimRow ?? "")
      .replace(/^\s*\|/, "")
      .replace(/\|\s*$/, "")
      .split("|")
      .map((c) => {
        const t = c.trim();
        if (t.startsWith(":") && t.endsWith(":")) return "center";
        if (t.endsWith(":")) return "right";
        if (t.startsWith(":")) return "left";
        return "";
      });
    const row = (r: SyntaxNode, tag: "th" | "td") => {
      let i = 0;
      let out = "<tr>";
      for (let c = r.firstChild; c; c = c.nextSibling) {
        if (c.name !== "TableCell") continue;
        const a = aligns[i++];
        out += `<${tag}${a ? ` align="${a}"` : ""}>${this.inline(c)}</${tag}>`;
      }
      return out + "</tr>";
    };
    let head = "";
    let body = "";
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.name === "TableHeader") head += row(c, "th");
      else if (c.name === "TableRow") body += row(c, "td");
    }
    return `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  // ----- inline -----

  /** Render the inline content of `node` between `from` and `to`. */
  private inline(node: SyntaxNode, from = node.from, to = node.to): string {
    let out = "";
    let pos = from;
    let afterQuote = false;
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to <= from || c.from >= to) continue;
      if (c.from > pos) out += this.textGap(this.text.slice(pos, c.from), afterQuote);
      afterQuote = c.name === "QuoteMark" || c.name === "TaskMarker";
      out += this.inlineNode(c);
      pos = Math.max(pos, c.to);
    }
    if (pos < to) out += this.textGap(this.text.slice(pos, to), afterQuote);
    return out;
  }

  private textGap(s: string, afterQuote: boolean): string {
    if (afterQuote) s = s.replace(/^ /, "");
    // Leading indentation on continuation lines is not content.
    s = s.replace(/\n[ \t]+/g, "\n");
    const esc = escapeHtml(s);
    return this.opts.strictLineBreaks ? esc : esc.replace(/\n/g, "<br>\n");
  }

  private inlineNode(n: SyntaxNode): string {
    const name = n.name;
    if (SKIP.has(name)) return "";
    switch (name) {
      case "Emphasis":
        return `<em>${this.inline(n)}</em>`;
      case "StrongEmphasis":
        return `<strong>${this.inline(n)}</strong>`;
      case "Strikethrough":
        return `<del>${this.inline(n)}</del>`;
      case "Highlight":
        return `<mark>${this.inline(n)}</mark>`;
      case "InlineCode": {
        const marks = n.getChildren("CodeMark");
        const from = marks[0]?.to ?? n.from;
        const to = marks[1]?.from ?? n.to;
        let code = this.text.slice(from, to).replace(/\n/g, " ");
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        return `<code>${escapeHtml(code)}</code>`;
      }
      case "Escape":
        return escapeHtml(this.slice(n).slice(1));
      case "Entity":
        return this.slice(n);
      case "HardBreak":
        return "<br>\n";
      case "HTMLTag":
        return this.slice(n);
      case "URL":
      case "Autolink": {
        let url = this.slice(n).replace(/^<|>$/g, "");
        if (!isExternalUrl(url)) url = url.includes("@") ? `mailto:${url}` : `https://${url}`;
        return this.externalLink(url, escapeHtml(this.slice(n).replace(/^<|>$/g, "")));
      }
      case "Wikilink":
        return this.wikilink(n);
      case "Embed":
        return this.embed(n);
      case "Link":
        return this.mdLink(n);
      case "Image":
        return this.mdImage(n);
      case "Tag": {
        const tag = this.slice(n);
        return `<a href="${escapeHtml(tag)}" class="tag" target="_blank" rel="noopener nofollow">${escapeHtml(tag)}</a>`;
      }
      case "InlineMath": {
        const tex = this.mathContent(n);
        return `<span class="math math-inline" data-tex="${escapeHtml(tex)}">${escapeHtml(tex)}</span>`;
      }
      case "FootnoteRef": {
        const label = n.getChild("FootnoteLabel");
        return label ? this.footnoteRef(this.slice(label), null) : "";
      }
      case "InlineFootnote": {
        const marks = n.getChildren("FootnoteMark");
        const html = this.inline(n, marks[0]?.to ?? n.from, marks[1]?.from ?? n.to);
        return this.footnoteRef(`inline-${this.inlineCount++}`, html);
      }
      default:
        return this.inline(n);
    }
  }

  private externalLink(href: string, label: string): string {
    return `<a href="${escapeHtml(href)}" class="external-link" target="_blank" rel="noopener nofollow">${label}</a>`;
  }

  private internalLink(linktext: string, label: string): string {
    const exists = this.opts.linkExists ? this.opts.linkExists(linktext) : true;
    const cls = exists ? "internal-link" : "internal-link is-unresolved";
    const h = escapeHtml(linktext);
    return `<a data-href="${h}" href="${h}" class="${cls}" target="_blank" rel="noopener nofollow">${label}</a>`;
  }

  private wikilink(n: SyntaxNode): string {
    const target = n.getChild("WikilinkTarget");
    const alias = n.getChild("WikilinkAlias");
    const link = target ? this.slice(target).trim() : "";
    const label = alias
      ? this.inline(n, alias.from, alias.to)
      : escapeHtml(defaultDisplayText(link));
    return this.internalLink(link, label);
  }

  private embed(n: SyntaxNode): string {
    const target = n.getChild("WikilinkTarget");
    const alias = n.getChild("WikilinkAlias");
    const link = target ? this.slice(target).trim() : "";
    const alt = alias ? this.slice(alias) : link;
    return `<span alt="${escapeHtml(alt)}" src="${escapeHtml(link)}" class="internal-embed" tabindex="-1"></span>`;
  }

  private linkParts(n: SyntaxNode) {
    const marks = n.getChildren("LinkMark");
    const url = n.getChild("URL");
    const labelFrom = marks[0]?.to ?? n.from;
    const labelTo = marks[1]?.from ?? labelFrom;
    return { url: url ? this.slice(url) : "", labelFrom, labelTo };
  }

  private mdLink(n: SyntaxNode): string {
    const { url, labelFrom, labelTo } = this.linkParts(n);
    const label = this.inline(n, labelFrom, labelTo);
    if (!url) return label;
    if (isExternalUrl(url)) return this.externalLink(url, label);
    return this.internalLink(markdownUrlToLinktext(url), label);
  }

  private mdImage(n: SyntaxNode): string {
    const { url, labelFrom, labelTo } = this.linkParts(n);
    const alt = this.text.slice(labelFrom, labelTo);
    if (isExternalUrl(url)) {
      return `<img alt="${escapeHtml(alt)}" src="${escapeHtml(url)}" referrerpolicy="no-referrer">`;
    }
    const link = markdownUrlToLinktext(url);
    return `<span alt="${escapeHtml(alt)}" src="${escapeHtml(link)}" class="internal-embed" tabindex="-1"></span>`;
  }

  private footnoteRef(key: string, inlineHtml: string | null): string {
    let fn = this.footnotes.get(key);
    if (!fn) {
      fn = { key, n: this.footnotes.size + 1, html: inlineHtml };
      this.footnotes.set(key, fn);
    }
    const id = escapeHtml(key);
    return `<sup data-footnote-id="fnref-${fn.n}-${id}" class="footnote-ref" id="fnref-${fn.n}-${id}"><a href="#fn-${fn.n}-${id}" class="footnote-link">${fn.n}</a></sup>`;
  }

  private footnoteSection(): string {
    if (this.footnotes.size === 0) return "";
    let items = "";
    for (const fn of this.footnotes.values()) {
      let html = fn.html;
      if (html === null) {
        const def = this.footnoteDefs.get(fn.key);
        const label = def?.getChild("FootnoteLabel");
        html = def && label ? this.inline(def, label.to + 2, def.to).trim() : "";
      }
      const id = escapeHtml(fn.key);
      items +=
        `<li data-footnote-id="fn-${fn.n}-${id}" id="fn-${fn.n}-${id}">` +
        `<p>${html} <a href="#fnref-${fn.n}-${id}" class="footnote-backref footnote-link">\u21a9\ufe0e</a></p></li>`;
    }
    return `<section class="footnotes"><hr class="footnotes-sep"><ol>${items}</ol></section>`;
  }
}

/** Render note text to (unsanitized) HTML. Always pass the result through a sanitizer. */
export function renderToHtml(
  text: string,
  opts: RenderOptions = {},
  tree: Tree = parseMarkdown(text),
): string {
  return new Renderer(text, opts).render(tree);
}
