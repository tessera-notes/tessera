<script lang="ts">
  import { TFile, TFolder, type TAbstractFile } from "@tessera-notes/core";
  import { VAULT_PATH_MIME } from "@tessera-notes/editor";
  import type { TesseraApp } from "../app.svelte";
  import type { ExplorerState } from "./explorer-state.svelte";
  import { sortedChildren } from "./explorer";
  import Icon from "./Icon.svelte";
  import Self from "./TreeItem.svelte";

  let { app, file, ex, depth = 0 }: { app: TesseraApp; file: TAbstractFile; ex: ExplorerState; depth?: number } = $props();

  const isFolder = $derived(file instanceof TFolder);
  const expanded = $derived(ex.expanded.has(file.path));
  const children = $derived.by(() => {
    void app.treeVersion;
    void ex.version;
    return file instanceof TFolder && expanded
      ? sortedChildren(file, ex.sortOrder, app.config.app().showUnsupportedFiles)
      : [];
  });
  const active = $derived.by(() => {
    void app.workspace.version;
    return app.workspace.activeFile === file;
  });
  const renaming = $derived(ex.renaming === file.path);
  // Files show their name without the extension; other types carry a tag (as Obsidian).
  const label = $derived(file instanceof TFile ? file.basename : file.name);

  function onClick(e: MouseEvent) {
    if (file instanceof TFolder) {
      ex.toggle(file.path);
    } else if (file instanceof TFile) {
      void app.workspace.openFile(file, { newLeaf: e.ctrlKey || e.metaKey || e.button === 1 });
      ex.onOpen?.();
    }
  }

  function onContext(e: MouseEvent) {
    const items: Parameters<TesseraApp["showMenu"]>[1] = [];
    if (file instanceof TFolder) {
      items.push(
        { title: "New note", icon: "file-plus", action: () => void app.createNewNote(file.path) },
        { title: "New folder", icon: "folder-plus", action: async () => {
            const p = await app.createNewFolder(file.path);
            ex.expanded.add(file.path);
            ex.renaming = p;
          } },
        "separator",
      );
    } else if (file instanceof TFile) {
      items.push({ title: "Open in new tab", icon: "file-plus-2", action: () => void app.workspace.openFile(file as TFile, { newLeaf: true }) }, "separator");
    }
    if (app.corePluginEnabled("bookmarks")) {
      const marked = app.isBookmarked(file.path);
      items.push({
        title: marked ? "Remove bookmark" : "Bookmark",
        icon: "bookmark",
        action: () => void app.toggleBookmark({ type: file instanceof TFolder ? "folder" : "file", ctime: Date.now(), path: file.path }),
      });
    }
    items.push(
      { title: "Rename...", icon: "pencil", action: () => (ex.renaming = file.path) },
      { title: "Delete", icon: "trash-2", warning: true, action: () => void app.deleteFile(file) },
    );
    if (app.platform.showInFolder) {
      items.push("separator", { title: "Show in system explorer", icon: "folder-open", action: () => app.platform.showInFolder!(app.vaultPath, file.path) });
    }
    app.showMenu(e, items);
  }

  function focusSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }

  async function commitRename(value: string) {
    ex.renaming = null;
    if (value.trim() && value.trim() !== label) await app.renameFile(file, value);
  }

  function onDragStart(e: DragEvent) {
    if (!e.dataTransfer) return;
    e.dataTransfer.setData(VAULT_PATH_MIME, file.path);
    e.dataTransfer.setData("text/plain", file.path);
    e.dataTransfer.effectAllowed = "copyMove";
    ex.dragging = file;
  }

  let dropTarget = $state(false);
  function onDragOver(e: DragEvent) {
    const dragged = ex.dragging;
    if (!(file instanceof TFolder) || !dragged || dragged === file) return;
    if (dragged instanceof TFolder && (file.path + "/").startsWith(dragged.path + "/")) return;
    e.preventDefault();
    dropTarget = true;
  }
  async function onDrop(e: DragEvent) {
    dropTarget = false;
    const dragged = ex.dragging;
    ex.dragging = null;
    if (!(file instanceof TFolder) || !dragged || dragged.parent === file) return;
    e.preventDefault();
    const target = file.isRoot() ? dragged.name : `${file.path}/${dragged.name}`;
    try {
      await app.fileManager.renameFile(dragged, target);
      ex.expanded.add(file.path);
    } catch (err) {
      app.notice((err as Error).message);
    }
  }
</script>

<div class="tree-item" class:nav-folder={isFolder} class:nav-file={!isFolder} class:is-collapsed={isFolder && !expanded}>
  <div
    class="tree-item-self is-clickable"
    class:nav-folder-title={isFolder}
    class:nav-file-title={!isFolder}
    class:mod-collapsible={isFolder}
    class:is-active={active}
    class:is-being-dragged-over={dropTarget}
    data-path={file.path}
    style="padding-inline-start: {24 + depth * 17}px; margin-inline-start: {-depth * 17}px"
    draggable={!renaming}
    role="treeitem"
    aria-selected={active}
    aria-expanded={isFolder ? expanded : undefined}
    tabindex="0"
    onclick={onClick}
    onauxclick={(e) => e.button === 1 && onClick(e)}
    onkeydown={(e) => {
      if (e.key === "Enter") onClick(e as unknown as MouseEvent);
      if (e.key === "F2") ex.renaming = file.path;
    }}
    oncontextmenu={onContext}
    ondragstart={onDragStart}
    ondragend={() => (ex.dragging = null)}
    ondragover={onDragOver}
    ondragleave={() => (dropTarget = false)}
    ondrop={onDrop}
  >
    {#if isFolder}
      <div class="tree-item-icon collapse-icon" class:is-collapsed={!expanded}><Icon name="chevron-down" size={10} /></div>
    {/if}
    {#if renaming}
      <input
        class="nav-rename-input"
        value={label}
        use:focusSelect
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") void commitRename(e.currentTarget.value);
          if (e.key === "Escape") ex.renaming = null;
        }}
        onblur={(e) => void commitRename(e.currentTarget.value)}
      />
    {:else}
      <div class="tree-item-inner" class:nav-folder-title-content={isFolder} class:nav-file-title-content={!isFolder}>{label}</div>
      {#if file instanceof TFile && file.extension !== "md"}
        <div class="nav-file-tag">{file.extension}</div>
      {/if}
    {/if}
  </div>
  {#if isFolder && expanded}
    <div class="tree-item-children nav-folder-children">
      {#each children as child (child.path)}
        <Self {app} file={child} ex={ex} depth={depth + 1} />
      {/each}
    </div>
  {/if}
</div>
