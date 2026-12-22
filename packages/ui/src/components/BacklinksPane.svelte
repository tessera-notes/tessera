<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { linkedMentions, linkMention, type Mention, type MentionGroup, unlinkedMentions } from "../links";
  import Icon from "./Icon.svelte";
  import MentionList from "./MentionList.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;

  let linked = $state<MentionGroup[]>([]);
  let unlinked = $state<MentionGroup[] | null>(null);
  let showUnlinked = $state(false);

  const file = $derived.by(() => {
    void ws.version;
    return ws.activeFile;
  });

  $effect(() => {
    void app.treeVersion;
    const f = file;
    if (!f) {
      linked = [];
      return;
    }
    void linkedMentions(app.vault, app.metadataCache, f).then((g) => {
      if (f === file) linked = g;
    });
  });

  $effect(() => {
    void app.treeVersion;
    const f = file;
    unlinked = null;
    if (!f || !showUnlinked) return;
    void unlinkedMentions(app.vault, app.metadataCache, f).then((g) => {
      if (f === file) unlinked = g;
    });
  });

  async function link(g: MentionGroup, m: Mention) {
    if (!file) return;
    const ok = await linkMention(app.vault, app.metadataCache, file, g.source, m);
    if (!ok) app.notice("That text changed; nothing was linked.");
  }

  const count = (gs: MentionGroup[]) => gs.reduce((n, g) => n + g.mentions.length, 0);
</script>

<div class="backlink-pane">
  {#if !file}
    <div class="pane-empty">No file is open.</div>
  {:else}
    <div class="tree-item-self is-clickable backlink-section-title">
      <div class="tree-item-inner">Linked mentions</div>
      <div class="tree-item-flair-outer"><span class="tree-item-flair">{count(linked)}</span></div>
    </div>
    {#if linked.length}
      <MentionList {app} groups={linked} />
    {:else}
      <div class="search-empty-state">No backlinks found.</div>
    {/if}
    <div class="tree-item-self is-clickable backlink-section-title" role="button" tabindex="0"
      onclick={() => (showUnlinked = !showUnlinked)} onkeydown={(e) => e.key === "Enter" && (showUnlinked = !showUnlinked)}>
      <div class="tree-item-icon collapse-icon" class:is-collapsed={!showUnlinked}><Icon name="chevron-down" size={14} /></div>
      <div class="tree-item-inner">Unlinked mentions</div>
      {#if unlinked}<div class="tree-item-flair-outer"><span class="tree-item-flair">{count(unlinked)}</span></div>{/if}
    </div>
    {#if showUnlinked}
      {#if unlinked === null}
        <div class="search-empty-state">Searching...</div>
      {:else if unlinked.length}
        <MentionList {app} groups={unlinked} onLink={link} />
      {:else}
        <div class="search-empty-state">No unlinked mentions found.</div>
      {/if}
    {/if}
  {/if}
</div>
