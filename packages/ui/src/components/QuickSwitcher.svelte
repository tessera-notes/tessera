<script lang="ts">
  import { wantsCreateRow } from "../switcher-items";
  import { TFile } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import { fuzzyMatch } from "../fuzzy";
  import { isSupported } from "./explorer";
  import Highlight from "./Highlight.svelte";
  import SuggestModal from "./SuggestModal.svelte";

  let { app }: { app: TesseraApp } = $props();

  type Item = { kind: "file"; file: TFile; text: string; alias?: string } | { kind: "create"; name: string };

  const ws = app.workspace;
  const files = app.vault.getFiles().filter((f) => isSupported(f));
  const entries: { file: TFile; text: string; alias?: string }[] = [];
  for (const f of files) {
    entries.push({ file: f, text: f.extension === "md" ? f.path.slice(0, -3) : f.path });
    const aliases = app.metadataCache.getFileCache(f)?.frontmatter?.["aliases"];
    for (const a of Array.isArray(aliases) ? aliases : typeof aliases === "string" ? [aliases] : []) {
      if (typeof a === "string" && a.trim()) entries.push({ file: f, text: a, alias: a });
    }
  }

  function getItems(q: string) {
    let list: Item[];
    if (!q.trim()) {
      const recent = ws.recentFiles.filter((f) => app.vault.getFileByPath(f.path) && f !== ws.activeFile);
      const rest = files.filter((f) => !recent.includes(f)).sort((a, b) => b.stat.mtime - a.stat.mtime);
      list = [...recent, ...rest]
        .slice(0, 100)
        .map((f) => ({ kind: "file", file: f, text: f.extension === "md" ? f.path.slice(0, -3) : f.path }));
    } else {
      list = entries
        .map((e) => {
          const m = fuzzyMatch(q, e.text);
          // Matching the file name counts more than matching folders.
          const name = e.alias ?? e.file.basename;
          const nm = fuzzyMatch(q, name);
          return { e, score: m ? m.score + (nm ? nm.score : 0) : null };
        })
        .filter((x) => x.score !== null)
        .sort((a, b) => b.score! - a.score!)
        .slice(0, 100)
        .map(({ e }) => ({ kind: "file", ...e }));
      const exact = files.some((f) => f.basename.toLowerCase() === q.trim().toLowerCase());
      if (wantsCreateRow({ query: q, matches: list.length, exact, mobile: app.platform.isMobile })) list.push({ kind: "create", name: q.trim() });
    }
    return list.map((it, i) => ({ key: it.kind === "file" ? `${it.file.path}|${it.alias ?? ""}` : `create-${i}`, value: it }));
  }

  async function choose(it: Item | undefined, e: KeyboardEvent | MouseEvent, q: string) {
    const newLeaf = e.ctrlKey || e.metaKey;
    if (e.shiftKey && q.trim()) {
      await app.openLinkText(q.trim(), ws.activeFile?.path ?? "", newLeaf);
      return;
    }
    if (!it) return;
    if (it.kind === "create") await app.openLinkText(it.name, ws.activeFile?.path ?? "", newLeaf);
    else await ws.openFile(it.file, { newLeaf });
  }
</script>

<SuggestModal
  placeholder="Find or create a note..."
  {getItems}
  onClose={() => (app.prompt = null)}
  onChoose={choose}
  instructions={[["ctrl \u21b5", "to open in new tab"], ["shift \u21b5", "to create"]]}
>
  {#snippet item(it: Item, q: string)}
    {#if it.kind === "file"}
      <div class="suggestion-content">
        <div class="suggestion-title"><Highlight text={it.alias ?? it.text} query={q} /></div>
        {#if it.alias}<div class="suggestion-note">{it.text}</div>{/if}
      </div>
      {#if it.file.extension !== "md"}<div class="suggestion-aux"><span class="suggestion-flair">{it.file.extension}</span></div>{/if}
    {:else}
      <div class="suggestion-content"><div class="suggestion-title">{it.name}</div></div>
      <div class="suggestion-aux"><span class="suggestion-hotkey">Enter to create</span></div>
    {/if}
  {/snippet}
</SuggestModal>
