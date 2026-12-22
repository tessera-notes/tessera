// Live Preview: hide Markdown syntax and show rendered widgets, except where the cursor is,
// so the text stays plain Markdown while looking formatted.

import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, type Range, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { defaultDisplayText, isExternalUrl, markdownUrlToLinktext } from "@tessera-notes/markdown";
import { editorHost } from "./host";

const hide = Decoration.replace({});

function touches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

function lineTouches(state: EditorState, from: number, to: number): boolean {
  const a = state.doc.lineAt(from).from;
  const b = state.doc.lineAt(to).to;
  return touches(state, a, b);
}

// ---------- widgets ----------

class BulletWidget extends WidgetType {
  override toDOM() {
    const outer = document.createElement("span");
    outer.className = "list-bullet";
    outer.textContent = "\u2022";
    return outer;
  }
  override eq() {
    return true;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly ch: string,
    readonly pos: number,
  ) {
    super();
  }
  override eq(o: CheckboxWidget) {
    return o.ch === this.ch && o.pos === this.pos;
  }
  override toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "task-list-item-checkbox";
    input.checked = this.ch !== " ";
    input.dataset["task"] = this.ch;
    input.addEventListener("mousedown", (e) => e.preventDefault());
    input.addEventListener("click", (e) => {
      e.preventDefault();
      const next = this.ch === " " ? "x" : " ";
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: next } });
    });
    return input;
  }
  override ignoreEvent() {
    return true;
  }
}

class HrWidget extends WidgetType {
  override toDOM() {
    return document.createElement("hr");
  }
  override eq() {
    return true;
  }
}

/** A widget that renders through the host and puts the cursor inside its source when clicked. */
abstract class HostWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }
  override eq(o: HostWidget) {
    return o.source === this.source && o.constructor === this.constructor;
  }
  abstract render(view: EditorView): HTMLElement;
  override toDOM(view: EditorView) {
    const el = this.render(view);
    el.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("a, input, button")) return;
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return el;
  }
  override ignoreEvent() {
    return false;
  }
}

class EmbedWidget extends HostWidget {
  constructor(
    source: string,
    readonly link: string,
    readonly alt: string,
  ) {
    super(source);
  }
  render(view: EditorView) {
    const el = view.state.facet(editorHost).renderEmbed(this.link, this.alt);
    el.classList.add("cm-embed-block");
    return el;
  }
}

class ImageWidget extends HostWidget {
  constructor(
    source: string,
    readonly url: string,
    readonly alt: string,
  ) {
    super(source);
  }
  render() {
    const img = document.createElement("img");
    img.src = this.url;
    img.alt = this.alt;
    img.referrerPolicy = "no-referrer";
    return img;
  }
}

class MathWidget extends HostWidget {
  constructor(
    source: string,
    readonly display: boolean,
  ) {
    super(source);
  }
  render(view: EditorView) {
    const el = view.state.facet(editorHost).renderMath(this.source, this.display);
    el.classList.add(this.display ? "math-block" : "math-inline");
    return el;
  }
}

class PropertiesWidget extends WidgetType {
  constructor(readonly yaml: string) {
    super();
  }
  override eq(o: PropertiesWidget) {
    return o.yaml === this.yaml;
  }
  override toDOM(view: EditorView) {
    const host = view.state.facet(editorHost);
    const el = host.renderProperties(this.yaml) ?? document.createElement("div");
    el.classList.add("cm-properties-widget");
    return el;
  }
  override destroy(dom: HTMLElement) {
    // The facet is gone once the view is destroyed, so the element carries its own cleanup.
    (dom as HTMLElement & { tesseraDestroy?: () => void }).tesseraDestroy?.();
  }
  override ignoreEvent() {
    return true;
  }
}

class MarkdownBlockWidget extends HostWidget {
  constructor(
    source: string,
    readonly cls: string,
  ) {
    super(source);
  }
  render(view: EditorView) {
    const el = view.state.facet(editorHost).renderMarkdown(this.source);
    el.classList.add("cm-embed-block", this.cls);
    return el;
  }
}

// ---------- inline decorations (visible range only) ----------

function linkMark(linktext: string, external: boolean, unresolved: boolean) {
  return Decoration.mark({
    class: external
      ? "cm-link cm-underline external-link"
      : `cm-hmd-internal-link cm-underline${unresolved ? " is-unresolved" : ""}`,
    attributes: external ? { "data-tessera-url": linktext } : { "data-tessera-link": linktext },
  });
}

function inlineDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const host = state.facet(editorHost);
  const out: Range<Decoration>[] = [];
  const doc = state.doc;

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(ref) {
        const node = ref.node;
        const name = node.name;
        const parent = node.parent;

        if (/^ATXHeading\d$/.test(name)) {
          if (!lineTouches(state, node.from, node.to)) {
            const mark = node.getChild("HeaderMark");
            if (mark) {
              const end = Math.min(
                node.to,
                mark.to + (doc.sliceString(mark.to, mark.to + 1) === " " ? 1 : 0),
              );
              out.push(hide.range(mark.from, end));
            }
            // Closing #s
            const marks = node.getChildren("HeaderMark");
            if (marks.length > 1) {
              const last = marks[marks.length - 1]!;
              out.push(hide.range(last.from - 1 >= node.from ? last.from - 1 : last.from, last.to));
            }
          }
          return;
        }

        switch (name) {
          case "EmphasisMark":
          case "StrikethroughMark":
          case "HighlightMark":
            if (parent && !touches(state, parent.from, parent.to))
              out.push(hide.range(node.from, node.to));
            return;
          case "CodeMark":
            if (parent?.name === "InlineCode" && !touches(state, parent.from, parent.to)) {
              out.push(hide.range(node.from, node.to));
            }
            return;
          case "Comment":
            if (!touches(state, node.from, node.to)) out.push(hide.range(node.from, node.to));
            return false;
          case "Wikilink":
            wikilink(node);
            return false;
          case "Embed":
            if (!touches(state, node.from, node.to)) {
              const target = node.getChild("WikilinkTarget");
              const alias = node.getChild("WikilinkAlias");
              const link = target ? doc.sliceString(target.from, target.to).trim() : "";
              const alt = alias ? doc.sliceString(alias.from, alias.to) : link;
              out.push(
                Decoration.replace({
                  widget: new EmbedWidget(doc.sliceString(node.from, node.to), link, alt),
                }).range(node.from, node.to),
              );
            }
            return false;
          case "Link":
            mdLink(node);
            return false;
          case "Image":
            mdImage(node);
            return false;
          case "URL":
            if (parent?.name !== "Link" && parent?.name !== "Image") {
              const url = doc.sliceString(node.from, node.to);
              out.push(
                linkMark(isExternalUrl(url) ? url : `https://${url}`, true, false).range(
                  node.from,
                  node.to,
                ),
              );
            }
            return;
          case "InlineMath":
            if (!touches(state, node.from, node.to)) {
              const marks = node.getChildren("MathMark");
              const tex = doc.sliceString(marks[0]?.to ?? node.from, marks[1]?.from ?? node.to);
              out.push(
                Decoration.replace({ widget: new MathWidget(tex, false) }).range(
                  node.from,
                  node.to,
                ),
              );
            }
            return false;
          case "ListMark":
            if (parent?.parent?.name === "BulletList" && !touches(state, node.from, node.to)) {
              const task = parent.getChild("Task");
              if (!task)
                out.push(
                  Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to),
                );
            }
            return;
          case "TaskMarker":
            if (!touches(state, node.from, node.to)) {
              const ch = doc.sliceString(node.from + 1, node.from + 2);
              // Hide the list mark before the checkbox too, as Obsidian does.
              const item = parent?.parent;
              const lm = item?.getChild("ListMark");
              if (lm && item?.parent?.name === "BulletList" && !touches(state, lm.from, lm.to)) {
                out.push(hide.range(lm.from, node.from));
              }
              out.push(
                Decoration.replace({ widget: new CheckboxWidget(ch, node.from) }).range(
                  node.from,
                  node.to,
                ),
              );
            }
            return;
        }
        return;
      },
    });
  }

  function wikilink(node: SyntaxNode) {
    const target = node.getChild("WikilinkTarget");
    const alias = node.getChild("WikilinkAlias");
    const pipe = node.getChild("WikilinkPipe");
    const link = target ? doc.sliceString(target.from, target.to).trim() : "";
    const unresolved = link !== "" && !link.startsWith("#") && !host.linkExists(link);
    if (touches(state, node.from, node.to)) {
      if (target) out.push(linkMark(link, false, unresolved).range(target.from, target.to));
      return;
    }
    const marks = node.getChildren("WikilinkMark");
    if (alias && pipe && target) {
      out.push(hide.range(node.from, alias.from));
      out.push(linkMark(link, false, unresolved).range(alias.from, alias.to));
      out.push(hide.range(alias.to, node.to));
    } else if (target) {
      if (marks[0]) out.push(hide.range(marks[0].from, marks[0].to));
      const display = defaultDisplayText(link);
      if (display !== link) {
        out.push(
          Decoration.replace({ widget: new TextWidget(display, link, unresolved) }).range(
            target.from,
            target.to,
          ),
        );
      } else {
        out.push(linkMark(link, false, unresolved).range(target.from, target.to));
      }
      if (marks[1]) out.push(hide.range(marks[1].from, marks[1].to));
    }
  }

  function mdLink(node: SyntaxNode) {
    const marks = node.getChildren("LinkMark");
    const url = node.getChild("URL");
    if (!url || marks.length < 3) return;
    const dest = doc.sliceString(url.from, url.to);
    const external = isExternalUrl(dest);
    const linktext = external ? dest : markdownUrlToLinktext(dest);
    const labelFrom = marks[0]!.to;
    const labelTo = marks[1]!.from;
    const unresolved = !external && !host.linkExists(linktext);
    if (touches(state, node.from, node.to)) {
      out.push(linkMark(linktext, external, unresolved).range(labelFrom, labelTo));
      return;
    }
    out.push(hide.range(node.from, labelFrom));
    if (labelTo > labelFrom)
      out.push(linkMark(linktext, external, unresolved).range(labelFrom, labelTo));
    out.push(hide.range(labelTo, node.to));
  }

  function mdImage(node: SyntaxNode) {
    if (touches(state, node.from, node.to)) return;
    const marks = node.getChildren("LinkMark");
    const url = node.getChild("URL");
    if (!url || marks.length < 2) return;
    const dest = doc.sliceString(url.from, url.to);
    const alt = doc.sliceString(marks[0]!.to, marks[1]!.from);
    const source = doc.sliceString(node.from, node.to);
    const widget = isExternalUrl(dest)
      ? new ImageWidget(source, dest, alt)
      : new EmbedWidget(source, markdownUrlToLinktext(dest), alt);
    out.push(Decoration.replace({ widget }).range(node.from, node.to));
  }

  return Decoration.set(out, true);
}

/** Shows text such as "Note > Heading" in place of link source, and stays clickable. */
class TextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly link: string,
    readonly unresolved: boolean,
  ) {
    super();
  }
  override eq(o: TextWidget) {
    return o.text === this.text && o.link === this.link && o.unresolved === this.unresolved;
  }
  override toDOM() {
    const span = document.createElement("span");
    span.className = `cm-hmd-internal-link cm-underline${this.unresolved ? " is-unresolved" : ""}`;
    span.dataset["tesseraLink"] = this.link;
    span.textContent = this.text;
    return span;
  }
  override ignoreEvent() {
    return false;
  }
}

const inlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = inlineDecorations(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.selectionSet ||
        u.viewportChanged ||
        u.focusChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state)
      ) {
        this.decorations = inlineDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// ---------- block decorations (whole document, from a state field) ----------

const CALLOUT_RE = /^\s*\[!([^\]]+)\]/;

function blockDecorations(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  const doc = state.doc;
  syntaxTree(state).iterate({
    enter(ref) {
      const node = ref.node;
      const name = node.name;
      if (name === "Blockquote") {
        const para = node.getChild("Paragraph");
        if (para && CALLOUT_RE.test(doc.sliceString(para.from, para.to))) {
          const from = doc.lineAt(node.from).from;
          const to = doc.lineAt(node.to).to;
          if (!touches(state, from, to)) {
            out.push(
              Decoration.replace({
                widget: new MarkdownBlockWidget(doc.sliceString(from, to), "cm-callout"),
                block: true,
              }).range(from, to),
            );
          }
          return false;
        }
        return;
      }
      if (name === "Table") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        if (!touches(state, from, to)) {
          out.push(
            Decoration.replace({
              widget: new MarkdownBlockWidget(doc.sliceString(from, to), "cm-table-widget"),
              block: true,
            }).range(from, to),
          );
        }
        return false;
      }
      if (name === "BlockMath") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        if (!touches(state, from, to)) {
          const marks = node.getChildren("MathMark");
          const tex = doc
            .sliceString(
              marks[0]?.to ?? node.from,
              marks.length > 1 ? marks[marks.length - 1]!.from : node.to,
            )
            .trim();
          out.push(
            Decoration.replace({ widget: new MathWidget(tex, true), block: true }).range(from, to),
          );
        }
        return false;
      }
      if (name === "HorizontalRule") {
        if (!lineTouches(state, node.from, node.to)) {
          out.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
        }
        return false;
      }
      if (name === "CommentBlock") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        if (!touches(state, from, to))
          out.push(Decoration.replace({ block: true }).range(from, to));
        return false;
      }
      if (name === "FencedCode") {
        // ```query blocks show their results when the cursor is elsewhere.
        const info = node.getChild("CodeInfo");
        if (info && doc.sliceString(info.from, info.to).trim() === "query") {
          const from = doc.lineAt(node.from).from;
          const to = doc.lineAt(node.to).to;
          if (!touches(state, from, to)) {
            out.push(
              Decoration.replace({
                widget: new MarkdownBlockWidget(doc.sliceString(from, to), "cm-query-widget"),
                block: true,
              }).range(from, to),
            );
          }
        }
        return false;
      }
      if (name === "Frontmatter") {
        const mode = state.facet(editorHost).propertiesMode();
        if (mode === "source") return false;
        const content = node.getChild("FrontmatterContent");
        const yaml = content ? doc.sliceString(content.from, content.to) : "";
        const to = doc.lineAt(node.to).to;
        if (mode === "hidden") {
          out.push(Decoration.replace({ block: true }).range(node.from, to));
        } else if (state.facet(editorHost).canRenderProperties(yaml)) {
          out.push(
            Decoration.replace({ widget: new PropertiesWidget(yaml), block: true }).range(
              node.from,
              to,
            ),
          );
        }
        return false;
      }
      return;
    },
  });
  return Decoration.set(out, true);
}

const blockField = StateField.define<DecorationSet>({
  create: (state) => blockDecorations(state),
  update(value, tr) {
    if (tr.docChanged || tr.selection || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      return blockDecorations(tr.state);
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------- clicking links ----------

export const linkClickHandler = (livePreview: boolean) =>
  EditorView.domEventHandlers({
    mousedown(e, view) {
      const el = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-tessera-link], [data-tessera-url]",
      );
      if (!el) return false;
      const mod = e.ctrlKey || e.metaKey;
      // In source mode links open with ctrl/cmd-click only; in Live Preview a plain click opens.
      if (!livePreview && !mod) return false;
      if (e.button !== 0) return false;
      e.preventDefault();
      const host = view.state.facet(editorHost);
      const url = el.dataset["tesseraUrl"];
      if (url) host.openExternal(url);
      else host.openLink(el.dataset["tesseraLink"] ?? "", mod);
      return true;
    },
  });

export function livePreview(): Extension {
  return [
    inlinePlugin,
    blockField,
    EditorView.editorAttributes.of({ class: "is-live-preview" }),
    linkClickHandler(true),
  ];
}

export function sourceModeLinks(): Extension {
  return [linkClickHandler(false)];
}
