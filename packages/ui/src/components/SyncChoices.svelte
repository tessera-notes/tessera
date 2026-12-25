<script lang="ts">
  import { TFolder } from "@tessera-notes/core";
  import type { Category } from "@tessera-notes/sync";
  import type { TesseraApp } from "../app.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);
  const options = $derived(sync.syncOptions);

  const categories: [Category, string][] = [
    ["settings", "Settings"],
    ["themes", "Themes and snippets"],
    ["images", "Images"],
    ["audio", "Audio"],
    ["video", "Videos"],
    ["pdf", "PDFs"],
    ["other", "Other files"],
  ];

  /** The vault's folders, and excluded ones no longer there, so that they can
   * still be included again. */
  const folders = $derived.by(() => {
    void app.treeVersion;
    const here = app.vault
      .getAllLoadedFiles()
      .filter((f) => f instanceof TFolder && !f.isRoot())
      .map((f) => f.path);
    return [...new Set([...here, ...options.excludedFolders])].sort((a, b) => a.localeCompare(b));
  });

  function setCategory(c: Category, on: boolean) {
    void sync.setSyncOptions({ ...options, categories: { ...options.categories, [c]: on } });
  }

  function setExcluded(folder: string, excluded: boolean) {
    const rest = options.excludedFolders.filter((f) => f !== folder);
    void sync.setSyncOptions({ ...options, excludedFolders: excluded ? [...rest, folder] : rest });
  }
</script>

<div class="sync-choices">
  <div class="setting-item setting-item-heading"><div class="setting-item-name">What this device syncs</div></div>
  <p class="setting-item-description">
    Notes always sync. These choices apply to this device only. Turning something off keeps the files already here and stops syncing them. Files deleted on other devices meanwhile move to the trash when it is turned back on.
  </p>
  {#each categories as [c, label] (c)}
    <label class="sync-category">
      <input type="checkbox" name={`sync-${c}`} checked={options.categories[c]} onchange={(e) => setCategory(c, e.currentTarget.checked)} />
      {label}
    </label>
  {/each}

  <div class="setting-item setting-item-heading"><div class="setting-item-name">Excluded folders</div></div>
  <p class="setting-item-description">
    Moving a synced file into an excluded folder removes it from your other devices (it goes to their trash).
    Folders renamed outside Tessera (for example in Obsidian) or while it is closed lose their exclusion, and their files then sync.
  </p>
  <div class="sync-excluded-folders">
    {#each folders as f (f)}
      <label>
        <input type="checkbox" value={f} checked={options.excludedFolders.includes(f)} onchange={(e) => setExcluded(f, e.currentTarget.checked)} />
        {f}
      </label>
    {:else}
      <div class="setting-item-description">This vault has no folders.</div>
    {/each}
  </div>
</div>
