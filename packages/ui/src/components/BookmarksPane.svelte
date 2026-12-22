<script lang="ts">
  import { type BookmarkItem, removeBookmarks, TFile } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();
  const data = $derived(app.bookmarks());
  let collapsed = $state<Record<number, boolean>>({});

  function label(it: BookmarkItem): string {
    if (it.title) return it.title;
    if (it.type === "file" || it.type === "folder") {
      const path = String(it.path);
      const name = path.split("/").pop()!.replace(/\.md$/, "");
      return it.subpath ? `${name} ${String(it.subpath).replace(/^#\^?/, "> ").replace(/#/g, " > ")}` : name;
    }
    if (it.type === "search") return String(it.query);
    if (it.type === "url") return String(it.url);
    return it.type;
  }

  function icon(it: BookmarkItem) {
    return ({ file: it.subpath ? "heading" : "file", folder: "folder", search: "search", url: "globe", group: "folder-closed" } as Record<string, string>)[it.type] ?? "bookmark";
  }

  function missing(it: BookmarkItem) {
    return (it.type === "file" || it.type === "folder") && !app.vault.getAbstractFileByPath(String(it.path));
  }

  async function openItem(it: BookmarkItem, e: MouseEvent) {
    const newLeaf = e.ctrlKey || e.metaKey;
    if (it.type === "file") {
      const f = app.vault.getFileByPath(String(it.path));
      if (f instanceof TFile) await app.workspace.openFile(f, { newLeaf, subpath: it.subpath as string | undefined });
      else app.notice(`"${it.path}" no longer exists.`);
    } else if (it.type === "folder") {
      app.workspace.leftTab = "files";
    } else if (it.type === "search") {
      app.openSearch(String(it.query));
    } else if (it.type === "url") {
      app.platform.openExternal(String(it.url));
    }
  }

  function menu(e: MouseEvent, it: BookmarkItem) {
    app.showMenu(e, [
      {
        title: "Remove bookmark",
        icon: "trash-2",
        warning: true,
        action: () => void app.saveBookmarks(removeBookmarks(data, (x) => x === it)),
      },
    ]);
  }
</script>

<div class="workspace-leaf-content" data-type="bookmarks">
  {#if data.items.length === 0}
    <div class="pane-empty">No bookmarks yet. Use "Bookmark" in a file's menu or the command palette.</div>
  {/if}
  <div class="nav-files-container">
    {@render list(data.items, 0)}
  </div>
</div>

{#snippet list(items: BookmarkItem[], depth: number)}
  {#each items as it, i (it.ctime + ":" + i)}
    <div class="tree-item">
      <div class="tree-item-self is-clickable bookmark" class:is-unresolved={missing(it)} style="padding-inline-start: {8 + depth * 17}px"
        role="button" tabindex="0"
        onclick={(e) => (it.type === "group" ? (collapsed[it.ctime] = !collapsed[it.ctime]) : void openItem(it, e))}
        onkeydown={(e) => e.key === "Enter" && it.type !== "group" && void openItem(it, e as unknown as MouseEvent)}
        oncontextmenu={(e) => menu(e, it)}>
        <div class="tree-item-icon">
          {#if it.type === "group"}<span class="collapse-icon" class:is-collapsed={collapsed[it.ctime]}><Icon name="chevron-down" size={14} /></span>{:else}<Icon name={icon(it)} size={16} />{/if}
        </div>
        <div class="tree-item-inner">{label(it)}</div>
      </div>
      {#if it.type === "group" && !collapsed[it.ctime]}
        {@render list(((it as { items?: BookmarkItem[] }).items ?? []), depth + 1)}
      {/if}
    </div>
  {/each}
{/snippet}
