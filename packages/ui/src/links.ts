// Backlinks and unlinked mentions for the right sidebar.

import { type MetadataCache, TFile, type Vault } from "@tessera-notes/core";
import { getLinkpath, type Pos } from "@tessera-notes/markdown";

export interface Mention {
  /** Offsets of the matched text in the source note. */
  from: number;
  to: number;
  line: number;
  /** The whole line, for showing context. */
  lineText: string;
  /** Column range of the match inside lineText. */
  col: [number, number];
  matched: string;
}

export interface MentionGroup {
  source: TFile;
  mentions: Mention[];
}

function lineContext(text: string, from: number, to: number, line: number): Mention {
  const start = text.lastIndexOf("\n", from - 1) + 1;
  let end = text.indexOf("\n", to);
  if (end < 0) end = text.length;
  return {
    from,
    to,
    line,
    lineText: text.slice(start, end),
    col: [from - start, to - start],
    matched: text.slice(from, to),
  };
}

/** Notes that link to `file`, with each linking line. */
export async function linkedMentions(
  vault: Vault,
  cache: MetadataCache,
  file: TFile,
): Promise<MentionGroup[]> {
  const out: MentionGroup[] = [];
  for (const sourcePath of Object.keys(cache.getBacklinkSources(file)).sort()) {
    const source = vault.getFileByPath(sourcePath);
    const meta = source && cache.getFileCache(source);
    if (!source || !meta) continue;
    const text = await vault.cachedRead(source);
    const mentions: Mention[] = [];
    for (const ref of [...(meta.links ?? []), ...(meta.embeds ?? [])]) {
      const lp = getLinkpath(ref.link);
      if (!lp || cache.getFirstLinkpathDest(lp, source.path) !== file) continue;
      mentions.push(
        lineContext(
          text,
          ref.position.start.offset,
          ref.position.end.offset,
          ref.position.start.line,
        ),
      );
    }
    if (
      meta.frontmatterLinks?.some(
        (l) => cache.getFirstLinkpathDest(getLinkpath(l.link), source.path) === file,
      )
    ) {
      const fm = meta.frontmatterPosition;
      if (fm)
        mentions.unshift({
          from: fm.start.offset,
          to: fm.start.offset,
          line: 0,
          lineText: "(in properties)",
          col: [0, 0],
          matched: "",
        });
    }
    mentions.sort((a, b) => a.from - b.from);
    if (mentions.length) out.push({ source, mentions });
  }
  return out;
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Names a note can be mentioned by: its file name and its aliases. */
export function mentionNames(cache: MetadataCache, file: TFile): string[] {
  const aliases = cache.getFileCache(file)?.frontmatter?.["aliases"];
  const list = Array.isArray(aliases) ? aliases : typeof aliases === "string" ? [aliases] : [];
  return [
    file.basename,
    ...list.filter((a): a is string => typeof a === "string" && a.trim() !== ""),
  ];
}

/** Plain-text mentions of `file` in other notes that are not links yet. */
export async function unlinkedMentions(
  vault: Vault,
  cache: MetadataCache,
  file: TFile,
): Promise<MentionGroup[]> {
  const names = mentionNames(cache, file).sort((a, b) => b.length - a.length);
  if (!names.length) return [];
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${names.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`,
    "giu",
  );
  const out: MentionGroup[] = [];
  for (const source of vault.getMarkdownFiles()) {
    if (source === file) continue;
    const meta = cache.getFileCache(source);
    const text = await vault.cachedRead(source);
    const blocked: Pos[] = [
      ...(meta?.links ?? []).map((l) => l.position),
      ...(meta?.embeds ?? []).map((l) => l.position),
      ...(meta?.tags ?? []).map((t) => t.position),
      ...(meta?.sections ?? [])
        .filter((s) => ["code", "yaml", "comment", "math", "html"].includes(s.type))
        .map((s) => s.position),
    ];
    const inBlocked = (a: number, b: number) =>
      blocked.some((p) => a < p.end.offset && b > p.start.offset);
    const mentions: Mention[] = [];
    for (const m of text.matchAll(re)) {
      const from = m.index!;
      const to = from + m[0].length;
      if (inBlocked(from, to)) continue;
      // Skip inline code and URLs on the same line.
      const lineStart = text.lastIndexOf("\n", from - 1) + 1;
      const before = text.slice(lineStart, from);
      if ((before.match(/`/g)?.length ?? 0) % 2 === 1) continue;
      if (/\S*:\/\/\S*$/.test(before)) continue;
      const line = text.slice(0, from).split("\n").length - 1;
      mentions.push(lineContext(text, from, to, line));
    }
    if (mentions.length) out.push({ source, mentions });
  }
  return out.sort((a, b) => a.source.path.localeCompare(b.source.path));
}

/** Turn one unlinked mention into a link. Does nothing if the text changed meanwhile. */
export async function linkMention(
  vault: Vault,
  cache: MetadataCache,
  target: TFile,
  source: TFile,
  mention: Mention,
): Promise<boolean> {
  let done = false;
  await vault.process(source, (text) => {
    if (text.slice(mention.from, mention.to) !== mention.matched) return text;
    const linktext = cache.fileToLinktext(target, source.path);
    const shown = mention.matched;
    const link =
      shown === linktext || (shown === target.basename && linktext === target.basename)
        ? `[[${linktext}]]`
        : `[[${linktext}|${shown}]]`;
    done = true;
    return text.slice(0, mention.from) + link + text.slice(mention.to);
  });
  return done;
}

export { TFile };
