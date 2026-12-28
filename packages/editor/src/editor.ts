// The Markdown editor: CodeMirror 6 with Obsidian classes, Live Preview or Source mode,
// and behaviours driven by Obsidian's app.json settings.

import { closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { codeFolding, foldGutter, foldKeymap, indentUnit, syntaxTree } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  type Range,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  keymap,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { isExternalUrl, markdownUrlToLinktext } from "@tessera-notes/markdown";
import { vim } from "@replit/codemirror-vim";
import { attachmentHandling } from "./attachments";
import { linkAutocomplete } from "./autocomplete";
import { type EditorHost, editorHost } from "./host";
import { obsidianMarkdown } from "./language";
import { livePreview, sourceModeLinks } from "./live-preview";
import { obsidianClasses } from "./obsidian-classes";

export interface EditorSettings {
  livePreview: boolean;
  readableLineLength: boolean;
  spellcheck: boolean;
  showLineNumber: boolean;
  foldHeading: boolean;
  foldIndent: boolean;
  autoPairBrackets: boolean;
  autoPairMarkdown: boolean;
  smartIndentList: boolean;
  useTab: boolean;
  tabSize: number;
  vimMode: boolean;
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  livePreview: true,
  readableLineLength: true,
  spellcheck: true,
  showLineNumber: false,
  foldHeading: true,
  foldIndent: true,
  autoPairBrackets: true,
  autoPairMarkdown: true,
  smartIndentList: true,
  useTab: true,
  tabSize: 4,
  vimMode: false,
};

/** Marks transactions that came from a file change on disk. */
export const externalChange = Annotation.define<boolean>();

const MARKDOWN_PAIRS = new Set(["*", "_", "=", "~", "`", "%"]);

/** Typing a Markdown marker with text selected wraps the selection. */
const wrapSelection = EditorView.inputHandler.of((view, _from, _to, text) => {
  if (!MARKDOWN_PAIRS.has(text)) return false;
  const { state } = view;
  if (state.selection.ranges.every((r) => r.empty)) return false;
  view.dispatch(
    state.changeByRange((r) => {
      if (r.empty) {
        return {
          changes: { from: r.from, insert: text },
          range: EditorSelection.cursor(r.from + 1),
        };
      }
      return {
        changes: [
          { from: r.from, insert: text },
          { from: r.to, insert: text },
        ],
        range: EditorSelection.range(r.from + 1, r.to + 1),
      };
    }),
  );
  return true;
});

/** Toggle a wrapping marker such as ** around the selection or word. */
export function toggleWrap(marker: string) {
  return (view: EditorView): boolean => {
    const { state } = view;
    view.dispatch(
      state.changeByRange((r) => {
        let { from, to } = r;
        if (r.empty) {
          const word = state.wordAt(r.head);
          if (word) ({ from, to } = word);
        }
        const len = marker.length;
        const before = state.sliceDoc(from - len, from);
        const after = state.sliceDoc(to, to + len);
        if (before === marker && after === marker) {
          return {
            changes: [
              { from: from - len, to: from },
              { from: to, to: to + len },
            ],
            range: EditorSelection.range(r.anchor - len, r.head - len),
          };
        }
        return {
          changes: [
            { from, insert: marker },
            { from: to, insert: marker },
          ],
          range: r.empty
            ? EditorSelection.cursor(r.head + len)
            : EditorSelection.range(r.anchor + len, r.head + len),
        };
      }),
    );
    return true;
  };
}

/** In Source mode, mark links so ctrl/cmd-click can open them. */
const sourceLinkMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = this.build(u.view);
      }
    }
    build(view: EditorView): DecorationSet {
      const out: Range<Decoration>[] = [];
      const doc = view.state.doc;
      for (const { from, to } of view.visibleRanges) {
        syntaxTree(view.state).iterate({
          from,
          to,
          enter(ref) {
            if (ref.name === "WikilinkTarget") {
              const link = doc.sliceString(ref.from, ref.to).trim();
              out.push(
                Decoration.mark({ attributes: { "data-tessera-link": link } }).range(
                  ref.from,
                  ref.to,
                ),
              );
            } else if (ref.name === "URL") {
              const url = doc.sliceString(ref.from, ref.to);
              const attrs: Record<string, string> = isExternalUrl(url)
                ? { "data-tessera-url": url }
                : { "data-tessera-link": markdownUrlToLinktext(url) };
              out.push(Decoration.mark({ attributes: attrs }).range(ref.from, ref.to));
            }
          },
        });
      }
      return Decoration.set(out, true);
    }
  },
  { decorations: (v) => v.decorations },
);

export interface EditorOptions {
  parent: HTMLElement;
  doc: string;
  host: EditorHost;
  settings?: Partial<EditorSettings>;
  /** Called after every change to the document (not for setValue/applyExternal). */
  onChange?: (doc: string) => void;
  /** Start read-only (see `setReadOnly`). */
  readOnly?: boolean;
  /** Put the editor's classes (markdown-source-view, mod-cm6, is-live-preview,
   * is-readable-line-width, ...) on this ancestor instead of the editor
   * element, where Obsidian has them, so themes written for it apply. */
  classHost?: HTMLElement;
}

/** Read-only: no typing (the content is not editable), and no change from a
 * command or widget either. Changes from disk (`applyExternal`) still apply. */
function readOnlyExtensions(on: boolean): Extension {
  if (!on) return [];
  return [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    EditorState.changeFilter.of((tr) => tr.annotation(externalChange) === true),
  ];
}

export class MarkdownEditor {
  readonly view: EditorView;
  private mode = new Compartment();
  private behaviour = new Compartment();
  private hostSlot = new Compartment();
  private wrapper = new Compartment();
  private readOnlySlot = new Compartment();
  private readOnly: boolean;
  private extraClasses: string[] = [];
  private readonly classHost: HTMLElement | null;
  private readonly hostBaseClasses: string;
  private settings: EditorSettings;
  private silent = false;
  private readonly extensions: Extension[];

  constructor(opts: EditorOptions) {
    this.settings = { ...DEFAULT_EDITOR_SETTINGS, ...opts.settings };
    this.classHost = opts.classHost ?? null;
    this.hostBaseClasses = this.classHost?.className ?? "";
    this.readOnly = opts.readOnly ?? false;
    const onChange = opts.onChange;
    this.extensions = [
      this.hostSlot.of(editorHost.of(opts.host)),
      obsidianMarkdown(),
      obsidianClasses(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorView.lineWrapping,
      search({ top: true }),
      highlightSelectionMatches(),
      linkAutocomplete(),
      attachmentHandling(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
      ]),
      this.mode.of(this.modeExtensions()),
      this.behaviour.of(this.behaviourExtensions()),
      this.wrapper.of([]),
      this.readOnlySlot.of(readOnlyExtensions(this.readOnly)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !this.silent && onChange) onChange(u.state.doc.toString());
      }),
    ];
    this.view = new EditorView({
      parent: opts.parent,
      state: EditorState.create({ doc: opts.doc, extensions: this.extensions }),
    });
    // Obsidian's .cm-contentContainer is the direct parent of .cm-content, as the scroller is here.
    if (this.classHost) this.view.scrollDOM.classList.add("cm-contentContainer");
    this.applyWrapperClasses();
  }

  private modeExtensions(): Extension {
    return this.settings.livePreview ? livePreview() : [sourceLinkMarks, sourceModeLinks()];
  }

  private behaviourExtensions(): Extension {
    const s = this.settings;
    const ext: Extension[] = [
      // Vim goes first so its keys take precedence over the other keymaps.
      ...(s.vimMode ? [vim()] : []),
      EditorState.tabSize.of(s.tabSize),
      indentUnit.of(s.useTab ? "\t" : " ".repeat(s.tabSize)),
      EditorView.contentAttributes.of({ spellcheck: s.spellcheck ? "true" : "false" }),
      EditorState.languageData.of(() => [{ closeBrackets: { brackets: ["(", "[", "{"] } }]),
    ];
    if (s.autoPairBrackets) ext.push(closeBrackets());
    if (s.autoPairMarkdown) ext.push(wrapSelection);
    if (s.useTab) ext.push(keymap.of([indentWithTab]));
    if (s.showLineNumber) ext.push(lineNumbers());
    if (s.foldHeading || s.foldIndent) ext.push(codeFolding(), foldGutter());
    return ext;
  }

  /**
   * Classes on the editor element go through CodeMirror's attribute facet: classes added by
   * hand are dropped whenever CodeMirror updates the element (for example on focus).
   */
  private wrapperClasses(): Extension {
    const cls = ["markdown-source-view", "mod-cm6", "cm-s-obsidian", ...this.extraClasses];
    if (this.settings.livePreview) cls.push("is-live-preview");
    if (this.settings.readableLineLength) cls.push("is-readable-line-width");
    if (this.classHost) {
      this.classHost.className = [this.hostBaseClasses, ...cls].filter(Boolean).join(" ");
      return [];
    }
    return EditorView.editorAttributes.of({ class: cls.join(" ") });
  }

  private applyWrapperClasses() {
    this.view.dispatch({ effects: this.wrapper.reconfigure(this.wrapperClasses()) });
  }

  /** Add classes to the editor element (kept across CodeMirror updates). */
  addClass(...cls: string[]) {
    this.extraClasses.push(...cls);
    this.applyWrapperClasses();
  }

  get isLivePreview() {
    return this.settings.livePreview;
  }

  setSettings(settings: Partial<EditorSettings>) {
    this.settings = { ...this.settings, ...settings };
    this.view.dispatch({
      effects: [
        this.mode.reconfigure(this.modeExtensions()),
        this.behaviour.reconfigure(this.behaviourExtensions()),
      ],
    });
    this.applyWrapperClasses();
  }

  /** Allow or block editing (a shared vault this account may only read). */
  setReadOnly(on: boolean) {
    if (on === this.readOnly) return;
    this.readOnly = on;
    this.view.dispatch({ effects: this.readOnlySlot.reconfigure(readOnlyExtensions(on)) });
  }

  get isReadOnly() {
    return this.readOnly;
  }

  setHost(host: EditorHost) {
    this.view.dispatch({ effects: this.hostSlot.reconfigure(editorHost.of(host)) });
  }

  getValue(): string {
    return this.view.state.doc.toString();
  }

  /** Replace the whole document (opening another file). Clears undo history. */
  setValue(doc: string) {
    this.silent = true;
    try {
      // Compartments keep their current configuration when the state is recreated.
      const host = this.view.state.facet(editorHost);
      this.view.setState(EditorState.create({ doc, extensions: this.extensions }));
      this.view.dispatch({
        effects: [
          this.hostSlot.reconfigure(editorHost.of(host)),
          this.mode.reconfigure(this.modeExtensions()),
          this.behaviour.reconfigure(this.behaviourExtensions()),
          this.wrapper.reconfigure(this.wrapperClasses()),
          this.readOnlySlot.reconfigure(readOnlyExtensions(this.readOnly)),
        ],
      });
    } finally {
      this.silent = false;
    }
  }

  /**
   * Apply a change that came from disk, editing only the part that differs so the cursor,
   * scroll position and undo history survive.
   */
  applyExternal(next: string) {
    const cur = this.view.state.doc.toString();
    if (cur === next) return;
    let start = 0;
    const max = Math.min(cur.length, next.length);
    while (start < max && cur.charCodeAt(start) === next.charCodeAt(start)) start++;
    let endCur = cur.length;
    let endNext = next.length;
    while (
      endCur > start &&
      endNext > start &&
      cur.charCodeAt(endCur - 1) === next.charCodeAt(endNext - 1)
    ) {
      endCur--;
      endNext--;
    }
    this.silent = true;
    try {
      this.view.dispatch({
        changes: { from: start, to: endCur, insert: next.slice(start, endNext) },
        annotations: [externalChange.of(true)],
      });
    } finally {
      this.silent = false;
    }
  }

  focus() {
    this.view.focus();
  }

  destroy() {
    this.view.destroy();
  }
}

export type { Transaction };
