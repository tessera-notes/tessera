// Editor commands the app binds to hotkeys and the command palette (Obsidian command ids).

import { indentLess, indentMore, redo, undo } from "@codemirror/commands";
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

/** Toggle a list marker ("- " or "1. ") on each selected line. */
export function toggleListMarker(numbered: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const changes = [];
    const seen = new Set<number>();
    let n = 1;
    for (const r of state.selection.ranges) {
      for (let pos = r.from; pos <= r.to;) {
        const line = state.doc.lineAt(pos);
        pos = line.to + 1;
        if (seen.has(line.from)) continue;
        seen.add(line.from);
        const m = /^(\s*)((?:[-*+]|\d+[.)])\s+)?/.exec(line.text)!;
        const indent = m[1]!.length;
        const marker = m[2] ?? "";
        const isNumbered = /^\d/.test(marker);
        const from = line.from + indent;
        if (marker && isNumbered === numbered)
          changes.push({ from, to: from + marker.length, insert: "" });
        else changes.push({ from, to: from + marker.length, insert: numbered ? `${n++}. ` : "- " });
      }
    }
    view.dispatch({ changes });
    return true;
  };
}

/** Insert text at the cursor (for toolbar buttons such as "#"). */
export function insertText(text: string) {
  return (view: EditorView): boolean => {
    view.dispatch(view.state.replaceSelection(text));
    return true;
  };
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
    "editor:toggle-bullet-list": { name: "Toggle bullet list", run: toggleListMarker(false) },
    "editor:toggle-numbered-list": { name: "Toggle numbered list", run: toggleListMarker(true) },
    "editor:indent-list": { name: "Indent", run: indentMore },
    "editor:unindent-list": { name: "Unindent", run: indentLess },
    "editor:undo": { name: "Undo", run: undo },
    "editor:redo": { name: "Redo", run: redo },
    "editor:insert-tag": { name: "Add tag", run: insertText("#") },
    "editor:unfold-all": { name: "Unfold all headings and lists", run: unfoldAll },
  };
