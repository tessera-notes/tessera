// Note composer: merge notes and extract text into new notes, like Obsidian's core plugin.

import type { FileManager } from "./file-manager";
import { getFrontMatterInfo, parseProperties, processFrontMatter } from "./frontmatter";
import type { TFile, Vault } from "./vault";

/**
 * Append `source` to `target`, combine their properties (lists are joined, existing values
 * in the target win), point links to `source` at `target`, then delete `source`.
 */
export async function mergeNotes(
  vault: Vault,
  fm: FileManager,
  source: TFile,
  target: TFile,
  remove: (f: TFile) => Promise<void>,
): Promise<void> {
  const src = await vault.read(source);
  const srcProps = parseProperties(src) ?? {};
  const body = src.slice(getFrontMatterInfo(src).end);
  await vault.process(target, (text) => {
    let out = text;
    if (Object.keys(srcProps).length) {
      out =
        processFrontMatter(out, (p) => {
          for (const [k, v] of Object.entries(srcProps)) {
            if (!(k in p) || p[k] === null || p[k] === "") p[k] = v;
            else if (Array.isArray(p[k]) || Array.isArray(v)) {
              const a = Array.isArray(p[k]) ? (p[k] as unknown[]) : [p[k]];
              const b = Array.isArray(v) ? v : [v];
              p[k] = [...a, ...b.filter((x) => !a.includes(x))];
            }
          }
        }) ?? out;
    }
    const sep = out.length === 0 || out.endsWith("\n\n") ? "" : out.endsWith("\n") ? "\n" : "\n\n";
    return out + sep + body.replace(/^\n+/, "");
  });
  await fm.redirectLinks(source, target);
  await remove(source);
}

/** Section of a note under the heading at `offset`: from that heading to the next one of the same or higher level. */
export function headingSection(
  text: string,
  headings: { level: number; position: { start: { offset: number } } }[],
  offset: number,
) {
  let idx = -1;
  for (let i = 0; i < headings.length; i++)
    if (headings[i]!.position.start.offset <= offset) idx = i;
  if (idx < 0) return null;
  const h = headings[idx]!;
  const next = headings.slice(idx + 1).find((x) => x.level <= h.level);
  const from = h.position.start.offset;
  const to = next ? next.position.start.offset : text.length;
  return { from, to };
}
