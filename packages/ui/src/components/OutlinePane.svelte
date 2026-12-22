<script lang="ts">
  import { extractMetadata, type HeadingCache } from "@tessera-notes/markdown";
  import type { TesseraApp } from "../app.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;

  // Follow the editor live, not only saved content.
  let tick = $state(0);
  $effect(() => {
    const id = setInterval(() => tick++, 1000);
    return () => clearInterval(id);
  });

  let last = "";
  let headings = $state<HeadingCache[]>([]);
  $effect(() => {
    void tick;
    void ws.version;
    const v = ws.activeMarkdownView;
    const text = v?.getEditorValue() ?? "";
    if (text === last && headings.length) return;
    last = text;
    headings = v ? (extractMetadata(text).headings ?? []) : [];
  });

  const minLevel = $derived(Math.min(...headings.map((h) => h.level), 6));
</script>

<div class="outline-pane">
  {#if !ws.activeMarkdownView}
    <div class="pane-empty">No file is open.</div>
  {:else if !headings.length}
    <div class="search-empty-state">No headings found.</div>
  {:else}
    {#each headings as h, i (i)}
      <div class="tree-item-self is-clickable" style="padding-inline-start: {8 + (h.level - minLevel) * 17}px" role="button" tabindex="0"
        onclick={() => ws.activeMarkdownView?.scrollToOffset(h.position.start.offset)}
        onkeydown={(e) => e.key === "Enter" && ws.activeMarkdownView?.scrollToOffset(h.position.start.offset)}>
        <div class="tree-item-inner">{h.heading}</div>
      </div>
    {/each}
  {/if}
</div>
