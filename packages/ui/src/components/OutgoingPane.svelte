<script lang="ts">
  import { getLinkpath } from "@tessera-notes/markdown";
  import type { TFile } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;

  const data = $derived.by(() => {
    void ws.version;
    void app.treeVersion;
    const f = ws.activeFile;
    if (!f) return null;
    const meta = app.metadataCache.getFileCache(f);
    const resolved = new Map<string, TFile>();
    const unresolved = new Set<string>();
    for (const ref of [...(meta?.links ?? []), ...(meta?.embeds ?? []), ...(meta?.frontmatterLinks ?? [])]) {
      const lp = getLinkpath(ref.link);
      if (!lp) continue;
      const dest = app.metadataCache.getFirstLinkpathDest(lp, f.path);
      if (dest) resolved.set(dest.path, dest);
      else unresolved.add(lp);
    }
    return { file: f, resolved: [...resolved.values()], unresolved: [...unresolved] };
  });
</script>

<div class="outgoing-link-pane">
  {#if !data}
    <div class="pane-empty">No file is open.</div>
  {:else}
    <div class="tree-item-self backlink-section-title"><div class="tree-item-inner">Links</div><div class="tree-item-flair-outer"><span class="tree-item-flair">{data.resolved.length}</span></div></div>
    {#each data.resolved as f (f.path)}
      <div class="tree-item-self is-clickable" role="button" tabindex="0" onclick={(e) => void ws.openFile(f, { newLeaf: e.ctrlKey || e.metaKey })} onkeydown={(e) => e.key === "Enter" && void ws.openFile(f)}>
        <div class="tree-item-inner">{f.extension === "md" ? f.basename : f.name}</div>
      </div>
    {:else}
      <div class="search-empty-state">No links.</div>
    {/each}
    {#if data.unresolved.length}
      <div class="tree-item-self backlink-section-title"><div class="tree-item-inner">Unresolved links</div><div class="tree-item-flair-outer"><span class="tree-item-flair">{data.unresolved.length}</span></div></div>
      {#each data.unresolved as l (l)}
        <div class="tree-item-self is-clickable is-unresolved" role="button" tabindex="0" title="Click to create" onclick={() => void app.openLinkText(l, data.file.path)} onkeydown={() => {}}>
          <div class="tree-item-inner">{l}</div>
        </div>
      {/each}
    {/if}
  {/if}
</div>
