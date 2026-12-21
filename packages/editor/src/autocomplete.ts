// [[ link autocomplete.

import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import type { Extension } from "@codemirror/state";
import { editorHost } from "./host";

async function linkSource(ctx: CompletionContext): Promise<CompletionResult | null> {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const m = /(!?)\[\[([^\]|]*)$/.exec(before);
  if (!m) return null;
  const query = m[2]!;
  const from = ctx.pos - query.length;
  const host = ctx.state.facet(editorHost);
  const suggestions = await host.suggestLinks(query);
  const hasClose = ctx.state.doc.sliceString(ctx.pos, Math.min(line.to, ctx.pos + 2)) === "]]";

  const options: Completion[] = suggestions.map((s, i) => ({
    label: s.label,
    detail: s.detail,
    boost: -i,
    apply: (view, _c, f, t) => {
      const insert = `${s.insert}]]`;
      view.dispatch({
        changes: { from: f, to: hasClose ? t + 2 : t, insert },
        selection: { anchor: f + insert.length },
      });
    },
  }));
  return { from, options, filter: false };
}

export function linkAutocomplete(): Extension {
  return autocompletion({
    override: [linkSource],
    activateOnTyping: true,
    icons: false,
  });
}
