// Editor commands the app binds to hotkeys and the command palette (Obsidian command ids).

import { foldAll, unfoldAll } from "@codemirror/language";
import { openSearchPanel } from "@codemirror/search";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { toggleWrap } from "./editor";

/** Cycle the task status of each selected line: "- x" to "- [ ] x" to "- [x] x" to "- [ ] x". */
export function toggleChecklist(view: EditorView): boolean {
  const { state } = view;
  const changes = [];
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos <= r.to;) {
      const line = state.doc.lineAt(pos);
      pos = line.to + 1;
      if (seen.has(line.from)) continue;
      seen.add(line.from);
      const task = /^(\s*(?:[-*+]|\d+[.)])\s+)\[(.)\]/.exec(line.text);
      const item = /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(line.text);
      if (task) {
        const at = line.from + task[1]!.length + 1;
        changes.push({ from: at, to: at + 1, insert: task[2] === " " ? "x" : " " });
      } else if (item) {
        changes.push({ from: line.from + item[1]!.length, insert: "[ ] " });
      } else {
        const indent = /^\s*/.exec(line.text)![0].length;
        changes.push({ from: line.from + indent, insert: "- [ ] " });
      }
    }
  }
  view.dispatch({ changes });
  return true;
}

/** Wrap the selection in [[ ]] or insert an empty link, like Obsidian's "Insert link". */
export function insertWikilink(view: EditorView): boolean {
  view.dispatch(
    view.state.changeByRange((r) => {
      const text = view.state.sliceDoc(r.from, r.to);
      const insert = `[[${text}]]`;
      return {
        changes: { from: r.from, to: r.to, insert },
        range: text
          ? EditorSelection.range(r.from + 2, r.from + 2 + text.length)
          : EditorSelection.cursor(r.from + 2),
      };
    }),
  );
  return true;
}

export const editorCommands: Record<string, { name: string; run: (view: EditorView) => boolean }> =
  {
    "editor:toggle-bold": { name: "Toggle bold", run: toggleWrap("**") },
    "editor:toggle-italics": { name: "Toggle italics", run: toggleWrap("*") },
    "editor:toggle-strikethrough": { name: "Toggle strikethrough", run: toggleWrap("~~") },
    "editor:toggle-highlight": { name: "Toggle highlight", run: toggleWrap("==") },
    "editor:toggle-code": { name: "Toggle code", run: toggleWrap("`") },
    "editor:toggle-comments": { name: "Toggle comment", run: toggleWrap("%%") },
    "editor:toggle-checklist-status": { name: "Toggle checkbox status", run: toggleChecklist },
    "editor:insert-wikilink": { name: "Add internal link", run: insertWikilink },
    "editor:open-search": { name: "Search current file", run: openSearchPanel },
    "editor:open-search-replace": {
      name: "Search and replace in current file",
      run: openSearchPanel,
    },
    "editor:fold-all": { name: "Fold all headings and lists", run: foldAll },
    "editor:unfold-all": { name: "Unfold all headings and lists", run: unfoldAll },
  };
