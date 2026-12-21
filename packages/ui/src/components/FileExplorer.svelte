<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { sortedChildren, type SortOrder } from "./explorer";
  import { ExplorerState } from "./explorer-state.svelte";
  import Icon from "./Icon.svelte";
  import TreeItem from "./TreeItem.svelte";

  let { app, onOpen }: { app: TesseraApp; onOpen?: () => void } = $props();
  const ex = new ExplorerState();
  $effect(() => {
    ex.onOpen = onOpen ?? null;
  });

  const rootChildren = $derived.by(() => {
    void app.treeVersion;
    void app.settingsVersion;
    return sortedChildren(app.vault.root, ex.sortOrder, app.config.app().showUnsupportedFiles);
  });

  // Reveal the active file.
  $effect(() => {
    void app.workspace.version;
    const f = app.workspace.activeFile;
    for (let p = f?.parent; p && !p.isRoot(); p = p.parent) ex.expanded.add(p.path);
  });

  async function newFolder() {
    ex.renaming = await app.createNewFolder("/");
  }

  function sortMenu(e: MouseEvent) {
    const opts: [SortOrder, string][] = [
      ["alphabetical", "File name (A to Z)"],
      ["alphabeticalReverse", "File name (Z to A)"],
      ["byModifiedTime", "Modified time (new to old)"],
      ["byModifiedTimeReverse", "Modified time (old to new)"],
      ["byCreatedTime", "Created time (new to old)"],
      ["byCreatedTimeReverse", "Created time (old to new)"],
    ];
    app.showMenu(e, opts.map(([o, t]) => ({ title: (ex.sortOrder === o ? "\u2713 " : "") + t, action: () => (ex.sortOrder = o) })));
  }

  let rootDrop = $state(false);
  async function dropOnRoot(e: DragEvent) {
    rootDrop = false;
    const dragged = ex.dragging;
    ex.dragging = null;
    if (!dragged || dragged.parent?.isRoot()) return;
    e.preventDefault();
    try {
      await app.fileManager.renameFile(dragged, dragged.name);
    } catch (err) {
      app.notice((err as Error).message);
    }
  }
</script>

<div class="workspace-leaf-content" data-type="file-explorer">
  <div class="nav-header">
    <div class="nav-buttons-container">
      <button class="clickable-icon nav-action-button" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="square-pen" /></button>
      <button class="clickable-icon nav-action-button" aria-label="New folder" onclick={newFolder}><Icon name="folder-plus" /></button>
      <button class="clickable-icon nav-action-button" aria-label="Change sort order" onclick={sortMenu}><Icon name="arrow-up-narrow-wide" /></button>
      <button class="clickable-icon nav-action-button" aria-label="Collapse all" onclick={() => ex.collapseAll()}><Icon name="chevrons-down-up" /></button>
    </div>
  </div>
  <div
    class="nav-files-container node-insert-event"
    class:is-being-dragged-over={rootDrop}
    role="tree"
    tabindex="-1"
    ondragover={(e) => { if (ex.dragging) { e.preventDefault(); rootDrop = true; } }}
    ondragleave={() => (rootDrop = false)}
    ondrop={dropOnRoot}
    oncontextmenu={(e) => {
      if ((e.target as HTMLElement).closest(".tree-item-self")) return;
      app.showMenu(e, [
        { title: "New note", icon: "file-plus", action: () => void app.createNewNote("/") },
        { title: "New folder", icon: "folder-plus", action: newFolder },
      ]);
    }}
  >
    <div class="tree-item nav-folder mod-root">
      <div class="tree-item-children nav-folder-children">
        {#each rootChildren as child (child.path)}
          <TreeItem {app} file={child} ex={ex} />
        {/each}
      </div>
    </div>
  </div>
</div>
