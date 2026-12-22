<script lang="ts">
  import { extractMetadata, type FootnoteCache } from "@tessera-notes/markdown";
  import type { TesseraApp } from "../app.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;

  let tick = $state(0);
  $effect(() => {
    const id = setInterval(() => tick++, 1000);
    return () => clearInterval(id);
  });

  let text = $state("");
  $effect(() => {
    void tick;
    void ws.version;
    const next = ws.activeMarkdownView?.getEditorValue() ?? "";
    if (next !== text) text = next;
  });

  const notes = $derived.by(() => {
    const meta = extractMetadata(text);
    const defs = meta.footnotes ?? [];
    const refs = meta.footnoteRefs ?? [];
    return defs.map((d: FootnoteCache) => ({
      id: d.id,
      text: text.slice(d.position.start.offset, d.position.end.offset).replace(/^\[\^[^\]]+\]:\s*/, ""),
      at: d.position.start.offset,
      refs: refs.filter((r) => r.id === d.id).map((r) => r.position.start.offset),
    }));
  });
</script>

<div class="footnotes-pane">
  {#if !ws.activeMarkdownView}
    <div class="pane-empty">No file is open.</div>
  {:else if !notes.length}
    <div class="search-empty-state">No footnotes in this note.</div>
  {:else}
    {#each notes as n (n.id)}
      <div class="tree-item-self is-clickable footnote-item" role="button" tabindex="0"
        onclick={() => ws.activeMarkdownView?.scrollToOffset(n.refs[0] ?? n.at)}
        onkeydown={(e) => e.key === "Enter" && ws.activeMarkdownView?.scrollToOffset(n.at)}>
        <div class="tree-item-inner"><span class="footnote-id">[{n.id}]</span> {n.text}</div>
        {#if !n.refs.length}<div class="tree-item-flair-outer"><span class="tree-item-flair" title="Not referenced in the text">unused</span></div>{/if}
      </div>
    {/each}
  {/if}
</div>
