// The editor's Markdown language: CodeMirror's Markdown support configured with the same
// Obsidian syntax extensions the metadata cache and reading view use.

import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";
import { obsidianExtensions } from "@tessera-notes/markdown";

export function obsidianMarkdown(): Extension {
  return markdown({
    base: commonmarkLanguage,
    extensions: obsidianExtensions,
    codeLanguages: languages,
    addKeymap: true,
  });
}
