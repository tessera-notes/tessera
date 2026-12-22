<script lang="ts">
  import { getAllTags } from "@tessera-notes/markdown";
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app, onSearch }: { app: TesseraApp; onSearch: (query: string) => void } = $props();

  interface Node {
    name: string;
    full: string;
    count: number;
    children: Map<string, Node>;
  }

  let sortByCount = $state(false);
  let collapsed = $state<Record<string, boolean>>({});

  const tree = $derived.by(() => {
    void app.treeVersion;
    const root: Node = { name: "", full: "", count: 0, children: new Map() };
    for (const f of app.vault.getMarkdownFiles()) {
      const meta = app.metadataCache.getFileCache(f);
      if (!meta) continue;
      // Count each tag once per note, as Obsidian does; parents count their children.
      const seen = new Set<string>();
      for (const t of getAllTags(meta)) {
        const parts = t.slice(1).split("/").filter(Boolean);
        let node = root;
        let path = "";
        for (const p of parts) {
          path = path ? `${path}/${p}` : p;
          const key = p.toLowerCase();
          let child = node.children.get(key);
          if (!child) node.children.set(key, (child = { name: p, full: path, count: 0, children: new Map() }));
          if (!seen.has(path.toLowerCase())) {
            seen.add(path.toLowerCase());
            child.count++;
          }
          node = child;
        }
      }
    }
    return root;
  });

  function sorted(n: Node): Node[] {
    const list = [...n.children.values()];
    return sortByCount
      ? list.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      : list.sort((a, b) => a.name.localeCompare(b.name));
  }
</script>

<div class="tag-pane">
  <div class="nav-header">
    <div class="nav-buttons-container">
      <button class="clickable-icon nav-action-button" aria-label={sortByCount ? "Sort by name" : "Sort by frequency"} onclick={() => (sortByCount = !sortByCount)}>
        <Icon name={sortByCount ? "arrow-down-a-z" : "arrow-down-wide-narrow"} />
      </button>
    </div>
  </div>
  {#if tree.children.size === 0}
    <div class="search-empty-state">No tags found.</div>
  {/if}
  {@render nodes(tree, 0)}
</div>

{#snippet nodes(n: Node, depth: number)}
  {#each sorted(n) as child (child.full)}
    <div class="tree-item tag-pane-tag">
      <div class="tree-item-self is-clickable" style="padding-inline-start: {8 + depth * 17}px" role="button" tabindex="0"
        onclick={() => onSearch(`tag:#${child.full}`)} onkeydown={(e) => e.key === "Enter" && onSearch(`tag:#${child.full}`)}>
        {#if child.children.size}
          <div class="tree-item-icon collapse-icon" class:is-collapsed={collapsed[child.full]} role="button" tabindex="-1"
            onclick={(e) => { e.stopPropagation(); collapsed[child.full] = !collapsed[child.full]; }} onkeydown={() => {}}><Icon name="chevron-down" size={14} /></div>
        {/if}
        <div class="tree-item-inner tag-pane-tag-text">#{child.name}</div>
        <div class="tree-item-flair-outer"><span class="tree-item-flair">{child.count}</span></div>
      </div>
      {#if child.children.size && !collapsed[child.full]}
        {@render nodes(child, depth + 1)}
      {/if}
    </div>
  {/each}
{/snippet}
