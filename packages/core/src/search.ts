// Vault search with Obsidian's query syntax.
//
//   word "exact phrase" /regex/ a OR b -excluded (grouped terms)
//   file: path: content: tag: line: block: section: task: task-todo: task-done:
//   match-case: ignore-case: [property] [property:value]

import { type CachedMetadata, getAllTags } from "@tessera-notes/markdown";
import type { MetadataCache } from "./metadata-cache";
import type { TFile, Vault } from "./vault";

export type Operator =
  | "file"
  | "path"
  | "content"
  | "tag"
  | "line"
  | "block"
  | "section"
  | "task"
  | "task-todo"
  | "task-done"
  | "match-case"
  | "ignore-case";

const OPERATORS = new Set<string>([
  "file",
  "path",
  "content",
  "tag",
  "line",
  "block",
  "section",
  "task",
  "task-todo",
  "task-done",
  "match-case",
  "ignore-case",
]);

export type QueryNode =
  | { type: "term"; text: string; exact: boolean }
  | { type: "regex"; source: string; flags: string }
  | { type: "and"; items: QueryNode[] }
  | { type: "or"; items: QueryNode[] }
  | { type: "not"; item: QueryNode }
  | { type: "op"; op: Operator; item: QueryNode }
  | { type: "prop"; name: string; value: QueryNode | null };

// ---------- parsing ----------

type Token =
  | { t: "word"; v: string; exact: boolean }
  | { t: "regex"; v: string; flags: string }
  | { t: "op"; v: Operator }
  | { t: "prop"; name: string; value: string | null }
  | { t: "("; neg: boolean }
  | { t: ")" }
  | { t: "or" }
  | { t: "not" };

function tokenize(q: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && i + 1 < q.length && !/\s/.test(q[i + 1]!)) {
      out.push({ t: "not" });
      i++;
      continue;
    }
    if (c === "(") {
      out.push({ t: "(", neg: false });
      i++;
      continue;
    }
    if (c === ")") {
      out.push({ t: ")" });
      i++;
      continue;
    }
    if (c === '"') {
      const end = q.indexOf('"', i + 1);
      const v = end < 0 ? q.slice(i + 1) : q.slice(i + 1, end);
      out.push({ t: "word", v, exact: true });
      i = end < 0 ? q.length : end + 1;
      continue;
    }
    if (c === "/") {
      // Regex: up to the next unescaped slash.
      let j = i + 1;
      while (j < q.length && q[j] !== "/") j += q[j] === "\\" ? 2 : 1;
      if (j < q.length) {
        const flagsMatch = /^[a-z]*/.exec(q.slice(j + 1))![0];
        out.push({ t: "regex", v: q.slice(i + 1, j), flags: flagsMatch });
        i = j + 1 + flagsMatch.length;
        continue;
      }
    }
    if (c === "[") {
      const end = q.indexOf("]", i + 1);
      if (end > i) {
        const inner = q.slice(i + 1, end);
        const colon = inner.indexOf(":");
        out.push(
          colon < 0
            ? { t: "prop", name: inner.trim(), value: null }
            : {
                t: "prop",
                name: inner.slice(0, colon).trim(),
                value: inner.slice(colon + 1).trim(),
              },
        );
        i = end + 1;
        continue;
      }
    }
    // A plain word, possibly an operator like "file:".
    let j = i;
    while (j < q.length && !/[\s()"]/.test(q[j]!)) j++;
    const word = q.slice(i, j);
    const opMatch = /^([a-z-]+):(.*)$/.exec(word);
    if (opMatch && OPERATORS.has(opMatch[1]!)) {
      out.push({ t: "op", v: opMatch[1] as Operator });
      i = i + opMatch[1]!.length + 1;
      continue;
    }
    if (word === "OR") out.push({ t: "or" });
    else out.push({ t: "word", v: word, exact: false });
    i = j;
  }
  return out;
}

class Parser {
  private i = 0;
  constructor(private readonly toks: Token[]) {}

  parse(): QueryNode | null {
    const n = this.parseOr();
    return n;
  }

  private peek() {
    return this.toks[this.i];
  }

  private parseOr(): QueryNode | null {
    const items: QueryNode[] = [];
    const first = this.parseAnd();
    if (first) items.push(first);
    while (this.peek()?.t === "or") {
      this.i++;
      const next = this.parseAnd();
      if (next) items.push(next);
    }
    if (!items.length) return null;
    return items.length === 1 ? items[0]! : { type: "or", items };
  }

  private parseAnd(): QueryNode | null {
    const items: QueryNode[] = [];
    for (;;) {
      const t = this.peek();
      if (!t || t.t === "or" || t.t === ")") break;
      const n = this.parseUnary();
      if (n) items.push(n);
    }
    if (!items.length) return null;
    return items.length === 1 ? items[0]! : { type: "and", items };
  }

  private parseUnary(): QueryNode | null {
    const t = this.toks[this.i++];
    if (!t) return null;
    switch (t.t) {
      case "not": {
        const n = this.parseUnary();
        return n ? { type: "not", item: n } : null;
      }
      case "(": {
        const n = this.parseOr();
        if (this.peek()?.t === ")") this.i++;
        return n;
      }
      case "op": {
        const next = this.peek();
        if (!next || next.t === ")" || next.t === "or") {
          return { type: "op", op: t.v, item: { type: "and", items: [] } };
        }
        const n = this.parseUnary();
        return n ? { type: "op", op: t.v, item: n } : null;
      }
      case "word":
        return t.v ? { type: "term", text: t.v, exact: t.exact } : null;
      case "regex":
        return { type: "regex", source: t.v, flags: t.flags };
      case "prop": {
        if (t.value === null) return { type: "prop", name: t.name, value: null };
        const inner = new Parser(tokenize(t.value)).parse();
        return { type: "prop", name: t.name, value: inner };
      }
      default:
        return null;
    }
  }
}

export function parseQuery(query: string): QueryNode | null {
  return new Parser(tokenize(query)).parse();
}

// ---------- matching ----------

export interface SearchDoc {
  path: string;
  /** File name without extension for notes, with it for other files. */
  name: string;
  content: string;
  meta: CachedMetadata | null;
}

export type Range = [number, number];

export interface DocMatch {
  /** Ranges in the content that matched, for highlighting. */
  content: Range[];
  /** True if the file name or path matched. */
  name: boolean;
}

interface Ctx {
  doc: SearchDoc;
  caseSensitive: boolean;
}

/** A piece of text to search in, with its offset in the document. */
interface Scope {
  text: string;
  offset: number;
  /** Whether plain terms also look at the file name. */
  withName: boolean;
}

type Result = { ok: boolean; ranges: Range[]; name: boolean };
const FAIL: Result = { ok: false, ranges: [], name: false };

function findAll(hay: string, needle: string, cs: boolean, offset: number): Range[] {
  if (!needle) return [];
  const h = cs ? hay : hay.toLowerCase();
  const n = cs ? needle : needle.toLowerCase();
  const out: Range[] = [];
  for (let i = h.indexOf(n); i >= 0; i = h.indexOf(n, i + n.length)) {
    out.push([offset + i, offset + i + n.length]);
  }
  return out;
}

function regexAll(
  hay: string,
  source: string,
  flags: string,
  cs: boolean,
  offset: number,
): Range[] | null {
  let re: RegExp;
  try {
    const f = new Set((flags + "g").split(""));
    if (!cs) f.add("i");
    re = new RegExp(source, [...f].join(""));
  } catch {
    return null;
  }
  const out: Range[] = [];
  for (const m of hay.matchAll(re)) {
    if (m[0].length === 0) continue;
    out.push([offset + m.index!, offset + m.index! + m[0].length]);
  }
  return out;
}

function textMatches(node: QueryNode, text: string, cs: boolean): boolean {
  if (node.type === "term")
    return (cs ? text : text.toLowerCase()).includes(cs ? node.text : node.text.toLowerCase());
  if (node.type === "regex")
    return (regexAll(text, node.source, node.flags, cs, 0) ?? []).length > 0;
  if (node.type === "and") return node.items.every((n) => textMatches(n, text, cs));
  if (node.type === "or") return node.items.some((n) => textMatches(n, text, cs));
  if (node.type === "not") return !textMatches(node.item, text, cs);
  return false;
}

function evalNode(node: QueryNode, scope: Scope, ctx: Ctx): Result {
  const cs = ctx.caseSensitive;
  switch (node.type) {
    case "term": {
      const ranges = findAll(scope.text, node.text, cs, scope.offset);
      const name = scope.withName && findAll(ctx.doc.name, node.text, cs, 0).length > 0;
      return { ok: ranges.length > 0 || name, ranges, name };
    }
    case "regex": {
      const ranges = regexAll(scope.text, node.source, node.flags, cs, scope.offset) ?? [];
      const name =
        scope.withName && (regexAll(ctx.doc.name, node.source, node.flags, cs, 0) ?? []).length > 0;
      return { ok: ranges.length > 0 || name, ranges, name };
    }
    case "and": {
      const all: Range[] = [];
      let name = false;
      for (const n of node.items) {
        const r = evalNode(n, scope, ctx);
        if (!r.ok) return FAIL;
        all.push(...r.ranges);
        name ||= r.name;
      }
      return { ok: true, ranges: all, name };
    }
    case "or": {
      const all: Range[] = [];
      let ok = false;
      let name = false;
      for (const n of node.items) {
        const r = evalNode(n, scope, ctx);
        if (r.ok) {
          ok = true;
          all.push(...r.ranges);
          name ||= r.name;
        }
      }
      return ok ? { ok, ranges: all, name } : FAIL;
    }
    case "not": {
      const r = evalNode(node.item, scope, ctx);
      return r.ok ? FAIL : { ok: true, ranges: [], name: false };
    }
    case "prop":
      return evalProp(node, ctx);
    case "op":
      return evalOp(node.op, node.item, scope, ctx);
  }
}

function evalProp(node: Extract<QueryNode, { type: "prop" }>, ctx: Ctx): Result {
  const fm = ctx.doc.meta?.frontmatter;
  if (!fm) return FAIL;
  const key = Object.keys(fm).find((k) => k.toLowerCase() === node.name.toLowerCase());
  if (key === undefined) return FAIL;
  if (node.value === null) return { ok: true, ranges: [], name: false };
  const v = fm[key];
  const values = (Array.isArray(v) ? v : [v]).map((x) => (x === null ? "null" : String(x)));
  const ok = values.some((s) => textMatches(node.value!, s, ctx.caseSensitive));
  return ok ? { ok, ranges: [], name: false } : FAIL;
}

function evalOp(op: Operator, item: QueryNode, scope: Scope, ctx: Ctx): Result {
  const doc = ctx.doc;
  switch (op) {
    case "match-case":
      return evalNode(item, scope, { ...ctx, caseSensitive: true });
    case "ignore-case":
      return evalNode(item, scope, { ...ctx, caseSensitive: false });
    case "file":
      return textMatches(item, doc.name, ctx.caseSensitive)
        ? { ok: true, ranges: [], name: true }
        : FAIL;
    case "path":
      return textMatches(item, doc.path, ctx.caseSensitive)
        ? { ok: true, ranges: [], name: true }
        : FAIL;
    case "content":
      return evalNode(item, { ...scope, withName: false }, ctx);
    case "tag": {
      const tags = doc.meta ? getAllTags(doc.meta).map((t) => t.toLowerCase()) : [];
      const want = (n: QueryNode): boolean => {
        if (n.type === "term") {
          const t = (n.text.startsWith("#") ? n.text : `#${n.text}`).toLowerCase();
          return tags.some((x) => x === t || x.startsWith(t + "/"));
        }
        if (n.type === "or") return n.items.some(want);
        if (n.type === "and") return n.items.every(want);
        if (n.type === "not") return !want(n.item);
        return false;
      };
      if (!want(item)) return FAIL;
      // Highlight the tags in the body.
      const ranges: Range[] = (doc.meta?.tags ?? [])
        .filter((t) => textMatches(item, t.tag, false) || textMatches(item, t.tag.slice(1), false))
        .map((t) => [t.position.start.offset, t.position.end.offset]);
      return { ok: true, ranges, name: false };
    }
    case "line":
    case "block":
    case "section":
    case "task":
    case "task-todo":
    case "task-done": {
      const units = unitsFor(op, doc);
      const ranges: Range[] = [];
      for (const u of units) {
        const r = evalNode(item, { text: u.text, offset: u.offset, withName: false }, ctx);
        if (r.ok)
          ranges.push(
            ...(r.ranges.length ? r.ranges : [[u.offset, u.offset + u.text.length] as Range]),
          );
      }
      return ranges.length ? { ok: true, ranges, name: false } : FAIL;
    }
  }
}

function unitsFor(op: Operator, doc: SearchDoc): { text: string; offset: number }[] {
  const text = doc.content;
  if (op === "line") {
    const out: { text: string; offset: number }[] = [];
    let start = 0;
    for (const l of text.split("\n")) {
      out.push({ text: l, offset: start });
      start += l.length + 1;
    }
    return out;
  }
  if (op === "block") {
    return (doc.meta?.sections ?? []).map((s) => ({
      text: text.slice(s.position.start.offset, s.position.end.offset),
      offset: s.position.start.offset,
    }));
  }
  if (op === "section") {
    // From each heading to the next heading (or the start of the note to the first heading).
    const heads = (doc.meta?.headings ?? []).map((h) => h.position.start.offset);
    const bounds = [0, ...heads.filter((h) => h > 0), text.length];
    const out: { text: string; offset: number }[] = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      out.push({ text: text.slice(bounds[i]!, bounds[i + 1]!), offset: bounds[i]! });
    }
    return out;
  }
  // Tasks
  return (doc.meta?.listItems ?? [])
    .filter((l) => l.task !== undefined)
    .filter((l) => op === "task" || (op === "task-todo" ? l.task === " " : l.task !== " "))
    .map((l) => {
      const raw = text.slice(l.position.start.offset, l.position.end.offset);
      const firstLine = raw.split("\n")[0]!;
      return { text: firstLine, offset: l.position.start.offset };
    });
}

/** Match one document against a parsed query. Returns null if it does not match. */
export function matchDocument(query: QueryNode, doc: SearchDoc, opts: { caseSensitive?: boolean } = {}): DocMatch | null {
  const r = evalNode(
    query,
    { text: doc.content, offset: 0, withName: true },
    { doc, caseSensitive: opts.caseSensitive ?? false },
  );
  if (!r.ok) return null;
  const ranges = [...r.ranges].sort((a, b) => a[0] - b[0]);
  const merged: Range[] = [];
  for (const rg of ranges) {
    const last = merged[merged.length - 1];
    if (last && rg[0] <= last[1]) last[1] = Math.max(last[1], rg[1]);
    else merged.push([rg[0], rg[1]]);
  }
  return { content: merged, name: r.name };
}

// ---------- searching a vault ----------

export interface FileResult {
  file: TFile;
  match: DocMatch;
  content: string;
}

/**
 * Search every note in the vault. Yields to the event loop between batches so the UI stays
 * responsive; stop early by returning true from `onResult` or via `signal`.
 */
export async function searchVault(
  vault: Vault,
  cache: MetadataCache,
  query: string,
  onResult: (r: FileResult) => void | boolean,
  signal?: { aborted: boolean },
  opts: { caseSensitive?: boolean } = {},
): Promise<void> {
  const node = parseQuery(query);
  if (!node) return;
  const files = vault.getMarkdownFiles().sort((a, b) => a.path.localeCompare(b.path));
  const BATCH = 100;
  for (let i = 0; i < files.length; i += BATCH) {
    if (signal?.aborted) return;
    for (const file of files.slice(i, i + BATCH)) {
      const content = await vault.cachedRead(file);
      const match = matchDocument(node, {
        path: file.path,
        name: file.basename,
        content,
        meta: cache.getFileCache(file),
      }, opts);
      if (match && onResult({ file, match, content }) === true) return;
    }
    await new Promise((r) => setTimeout(r, 0));
  }
}
