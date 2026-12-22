<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import type { Mention, MentionGroup } from "../links";
  import Icon from "./Icon.svelte";

  let {
    app,
    groups,
    onLink,
  }: { app: TesseraApp; groups: MentionGroup[]; onLink?: (g: MentionGroup, m: Mention) => void } = $props();

  let collapsed = $state<Record<string, boolean>>({});

  function open(g: MentionGroup, m: Mention, e: MouseEvent) {
    void app.workspace.openFile(g.source, { newLeaf: e.ctrlKey || e.metaKey }).then(() => {
      app.workspace.activeMarkdownView?.scrollToOffset(m.from);
    });
  }
</script>

<div class="search-results-children">
  {#each groups as g (g.source.path)}
    <div class="tree-item search-result" class:is-collapsed={collapsed[g.source.path]}>
      <div
        class="tree-item-self search-result-file-title is-clickable"
        role="button"
        tabindex="0"
        onclick={() => (collapsed[g.source.path] = !collapsed[g.source.path])}
        onkeydown={(e) => e.key === "Enter" && (collapsed[g.source.path] = !collapsed[g.source.path])}
      >
        <div class="tree-item-icon collapse-icon" class:is-collapsed={collapsed[g.source.path]}><Icon name="chevron-down" size={14} /></div>
        <div class="tree-item-inner">{g.source.basename}</div>
        <div class="tree-item-flair-outer"><span class="tree-item-flair">{g.mentions.length}</span></div>
      </div>
      {#if !collapsed[g.source.path]}
        <div class="search-result-file-matches">
          {#each g.mentions as m (m.from + ":" + m.to)}
            <div class="search-result-file-match tappable" role="button" tabindex="0" onclick={(e) => open(g, m, e)} onkeydown={() => {}}>
              <span>{m.lineText.slice(Math.max(0, m.col[0] - 80), m.col[0])}</span><span class="search-result-file-matched-text">{m.lineText.slice(m.col[0], m.col[1])}</span><span>{m.lineText.slice(m.col[1], m.col[1] + 120)}</span>
              {#if onLink}
                <button class="search-result-hover-button mod-cta" onclick={(e) => { e.stopPropagation(); onLink(g, m); }}>Link</button>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/each}
</div>
