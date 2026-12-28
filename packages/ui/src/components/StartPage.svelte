<script lang="ts">
  import type { Platform, RecentVault } from "../platform";
  import { quickStart } from "../start-page";
  import CreateVaultForm from "./CreateVaultForm.svelte";
  import Icon from "./Icon.svelte";

  let {
    platform,
    onOpen,
    onSync,
    error = null,
  }: {
    platform: Platform;
    onOpen: (path: string, opts?: { created?: boolean }) => void;
    onSync: () => void;
    error?: string | null;
  } = $props();

  let recent = $state<RecentVault[]>([]);
  let creating = $state(false);
  let busy = $state(false);
  let localError = $state<string | null>(null);
  let menuFor = $state<{ vault: RecentVault; x: number; y: number } | null>(null);
  const shownError = $derived(localError ?? error);
  const canCreate = $derived(!!platform.createVault && !!platform.documentsPath);

  $effect(() => {
    void platform.loadRecentVaults().then((r) => (recent = r.sort((a, b) => b.lastOpened - a.lastOpened)));
  });

  async function run(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    localError = null;
    try {
      await fn();
    } catch (e) {
      localError = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  const quick = () => run(async () => onOpen(await quickStart(platform), { created: true }));

  const openFolder = () =>
    run(async () => {
      const p = await platform.pickVaultFolder();
      if (p) onOpen(p);
    });

  const openRecent = (v: RecentVault) =>
    run(async () => {
      if (platform.pathExists && !(await platform.pathExists(v.path)))
        throw new Error(`The folder "${v.path}" no longer exists. Remove it from the list, or open another vault.`);
      onOpen(v.path);
    });

  async function remove(v: RecentVault) {
    recent = recent.filter((r) => r.path !== v.path);
    await platform.saveRecentVaults(recent);
  }

  function showMenu(e: MouseEvent, v: RecentVault) {
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menuFor = { vault: v, x: r.left, y: r.bottom + 4 };
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && (menuFor = null)} />

<div class="start-page" class:has-recent={recent.length > 0}>
  {#if recent.length}
    <div class="start-page-recent" aria-label="Recent vaults">
      {#each recent as v (v.path)}
        <div
          class="recent-vaults-list-item"
          role="button"
          tabindex="0"
          title={v.path}
          onclick={() => void openRecent(v)}
          onkeydown={(e) => e.key === "Enter" && void openRecent(v)}
        >
          <div class="recent-vaults-list-item-name">{v.name}</div>
          <div class="recent-vaults-list-item-path">{v.path}</div>
          <button class="clickable-icon" aria-label="Vault options" onclick={(e) => showMenu(e, v)}><Icon name="more-horizontal" size={16} /></button>
        </div>
      {/each}
    </div>
  {/if}

  <div class="start-page-main">
    <div class="start-page-content">
      <div class="start-page-brand">
        <div class="start-page-logo" aria-hidden="true">
          <svg viewBox="0 0 48 48" width="96" height="96"><g fill="currentColor">
            <rect x="4" y="4" width="18" height="18" rx="3" opacity="0.95" />
            <rect x="26" y="4" width="18" height="18" rx="3" opacity="0.55" />
            <rect x="4" y="26" width="18" height="18" rx="3" opacity="0.55" />
            <rect x="26" y="26" width="18" height="18" rx="3" opacity="0.8" />
          </g></svg>
        </div>
        <h1>Tessera</h1>
        {#if platform.appVersion}<div class="start-page-version">Version {platform.appVersion}</div>{/if}
      </div>

      {#if shownError}<div class="start-page-error" role="alert">{shownError}</div>{/if}

      {#if creating}
        <CreateVaultForm
          {platform}
          onBack={() => (creating = false)}
          onCreated={(p) => onOpen(p, { created: true })}
        />
      {:else}
        {#if canCreate}
          <button class="mod-cta start-page-quick" disabled={busy} onclick={() => void quick()}>Quick start</button>
        {/if}
        <div class="start-page-card">
          {#if canCreate}
            <div class="start-page-row">
              <div class="start-page-row-info">
                <div class="start-page-row-name">Create new vault</div>
                <div class="start-page-row-desc">Create a new Tessera vault under a folder.</div>
              </div>
              <button class="mod-cta" disabled={busy} onclick={() => { localError = null; creating = true; }}>Create</button>
            </div>
          {/if}
          <div class="start-page-row">
            <div class="start-page-row-info">
              <div class="start-page-row-name">Open folder as vault</div>
              <div class="start-page-row-desc">Choose an existing folder of Markdown files.</div>
            </div>
            <button disabled={busy} onclick={() => void openFolder()}>Open</button>
          </div>
          <div class="start-page-row">
            <div class="start-page-row-info">
              <div class="start-page-row-name">Open vault from Tessera Sync</div>
              <div class="start-page-row-desc">Set up a synced vault with an existing remote vault.</div>
            </div>
            <button disabled={busy} onclick={onSync}>Sign in</button>
          </div>
        </div>
      {/if}
    </div>
  </div>
</div>

{#if menuFor}
  {@const v = menuFor.vault}
  <div class="menu-backdrop" role="presentation" onmousedown={() => (menuFor = null)}></div>
  <div class="menu" role="menu" style="left: {menuFor.x}px; top: {menuFor.y}px">
    {#if platform.showInFolder}
      <div class="menu-item" role="menuitem" tabindex="0"
        onclick={() => { menuFor = null; platform.showInFolder!(v.path, ""); }}
        onkeydown={(e) => e.key === "Enter" && (menuFor = null, platform.showInFolder!(v.path, ""))}>
        <div class="menu-item-icon"><Icon name="folder-open" size={16} /></div>
        <div class="menu-item-title">Show in folder</div>
      </div>
    {/if}
    <div class="menu-item" role="menuitem" tabindex="0"
      onclick={() => { menuFor = null; void remove(v); }}
      onkeydown={(e) => e.key === "Enter" && (menuFor = null, void remove(v))}>
      <div class="menu-item-icon"><Icon name="x" size={16} /></div>
      <div class="menu-item-title">Remove from list</div>
    </div>
  </div>
{/if}
