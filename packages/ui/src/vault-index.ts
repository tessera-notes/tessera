// Vault-wide tag and property statistics for autocomplete, rebuilt lazily after changes.

import type { MetadataCache, Vault } from "@tessera-notes/core";
import { getAllTags } from "@tessera-notes/markdown";

export class VaultIndex {
  private tags: [string, number][] | null = null;
  private props: Map<string, Map<string, number>> | null = null;

  constructor(
    private readonly vault: Vault,
    private readonly cache: MetadataCache,
  ) {
    cache.on("resolved", () => {
      this.tags = null;
      this.props = null;
    });
  }

  private build() {
    const tagCounts = new Map<string, number>();
    const props = new Map<string, Map<string, number>>();
    for (const f of this.vault.getMarkdownFiles()) {
      const meta = this.cache.getFileCache(f);
      if (!meta) continue;
      for (const t of getAllTags(meta)) {
        const tag = t.slice(1);
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
      for (const [k, v] of Object.entries(meta.frontmatter ?? {})) {
        let values = props.get(k);
        if (!values) props.set(k, (values = new Map()));
        for (const item of Array.isArray(v) ? v : [v]) {
          if (item === null || typeof item === "object") continue;
          const s = String(item);
          values.set(s, (values.get(s) ?? 0) + 1);
        }
      }
    }
    this.tags = [...tagCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    this.props = props;
  }

  suggestTags(query: string, limit = 50): string[] {
    if (!this.tags) this.build();
    const q = query.toLowerCase();
    const starts = this.tags!.filter(([t]) => t.toLowerCase().startsWith(q));
    const contains = this.tags!.filter(
      ([t]) => !t.toLowerCase().startsWith(q) && t.toLowerCase().includes(q),
    );
    return [...starts, ...contains].slice(0, limit).map(([t]) => t);
  }

  suggestPropertyNames(query: string, limit = 50): string[] {
    if (!this.props) this.build();
    const q = query.toLowerCase();
    return [...this.props!.entries()]
      .map(([k, vals]) => [k, [...vals.values()].reduce((a, b) => a + b, 0) || 1] as const)
      .filter(([k]) => k.toLowerCase().includes(q))
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([k]) => k);
  }

  suggestPropertyValues(name: string, query: string, limit = 50): string[] {
    if (!this.props) this.build();
    const vals = this.props!.get(name);
    if (!vals) return [];
    const q = query.toLowerCase();
    return [...vals.entries()]
      .filter(([v]) => v.toLowerCase().includes(q) && v !== query)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([v]) => v);
  }
}
