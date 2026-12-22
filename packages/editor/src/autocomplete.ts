// [[ link autocomplete.

import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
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

/** #tag completion, outside code and not for headings. */
export function tagSource(ctx: CompletionContext): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const m = /(?:^|\s)#([^\s#,.;:!?()[\]{}"'`]*)$/.exec(before);
  if (!m) return null;
  // "# " at line start is a heading, not a tag.
  if (m[1] === "" && /^\s*#$/.test(before) && !ctx.explicit) return null;
  const node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
  for (let n: typeof node | null = node; n; n = n.parent) {
    if (/Code|Frontmatter|Comment|Math/.test(n.name)) return null;
  }
  const query = m[1]!;
  const tags = ctx.state.facet(editorHost).suggestTags(query);
  if (!tags.length) return null;
  return {
    from: ctx.pos - query.length,
    options: tags.map((t, i) => ({ label: t, boost: -i, apply: `${t} ` })),
    validFor: /^[^\s#]*$/,
  };
}

/** Property names and values inside the frontmatter block. */
export function propertySource(ctx: CompletionContext): CompletionResult | null {
  const tree = syntaxTree(ctx.state);
  let inFm = false;
  for (
    let n: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(ctx.pos, -1);
    n;
    n = n.parent
  ) {
    if (n.name === "Frontmatter") inFm = true;
  }
  if (!inFm) return null;
  const host = ctx.state.facet(editorHost);
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  if (/^---\s*$/.test(line.text)) return null;

  const key = /^([^\s:#][^:]*)$/.exec(before);
  if (key) {
    const q = key[1]!;
    const names = host.suggestPropertyNames(q);
    if (!names.length) return null;
    return {
      from: line.from,
      options: names.map((n, i) => ({ label: n, boost: -i, apply: `${n}: ` })),
    };
  }
  const value = /^([^\s:#][^:]*):\s*(.*)$/.exec(before);
  const item = /^\s+-\s+(.*)$/.exec(before);
  let name: string | null = null;
  let q = "";
  if (value) {
    name = value[1]!.trim();
    q = value[2]!;
  } else if (item) {
    q = item[1]!;
    // The property this list belongs to is the nearest unindented "key:" line above.
    for (let n = line.number - 1; n >= 1; n--) {
      const t = ctx.state.doc.line(n).text;
      const k = /^([^\s:#][^:]*):/.exec(t);
      if (k) {
        name = k[1]!.trim();
        break;
      }
    }
  }
  if (!name) return null;
  const values = host.suggestPropertyValues(name, q);
  if (!values.length) return null;
  return { from: ctx.pos - q.length, options: values.map((v, i) => ({ label: v, boost: -i })) };
}

/** "/" commands, at the start of a line or after a space, outside code. */
export function slashSource(ctx: CompletionContext): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const m = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  if (!m) return null;
  for (
    let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(
      ctx.state,
    ).resolveInner(ctx.pos, -1);
    n;
    n = n.parent
  ) {
    if (/Code|Frontmatter|Math|URL|Link/.test(n.name)) return null;
  }
  const query = m[1]!;
  const host = ctx.state.facet(editorHost);
  const cmds = host.slashCommands(query);
  if (!cmds.length) return null;
  const from = ctx.pos - query.length - 1;
  return {
    from,
    filter: false,
    options: cmds.map((c, i) => ({
      label: c.name,
      detail: c.hotkey,
      boost: -i,
      apply: (view, _c, f, t) => {
        view.dispatch({ changes: { from: f, to: t, insert: "" } });
        queueMicrotask(() => host.runCommand(c.id));
      },
    })),
  };
}

export function linkAutocomplete(): Extension {
  return autocompletion({
    override: [linkSource, tagSource, propertySource, slashSource],
    activateOnTyping: true,
    icons: false,
  });
}
