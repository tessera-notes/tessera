<script lang="ts">
  import type { Platform, RecentVault } from "../platform";
  import Icon from "./Icon.svelte";

  let { platform, onOpen, error = null }: { platform: Platform; onOpen: (path: string) => void; error?: string | null } = $props();
  let recent = $state<RecentVault[]>([]);
  $effect(() => {
    void platform.loadRecentVaults().then((r) => (recent = r.sort((a, b) => b.lastOpened - a.lastOpened)));
  });

  async function pick() {
    const p = await platform.pickVaultFolder();
    if (p) onOpen(p);
  }

  async function remove(v: RecentVault) {
    recent = recent.filter((r) => r.path !== v.path);
    await platform.saveRecentVaults(recent);
  }
</script>

<div class="vault-picker">
  <div class="vault-picker-brand">
    <div class="vault-picker-logo" aria-hidden="true">
      <svg viewBox="0 0 48 48" width="56" height="56"><g fill="currentColor">
        <rect x="4" y="4" width="18" height="18" rx="3" opacity="0.95" />
        <rect x="26" y="4" width="18" height="18" rx="3" opacity="0.55" />
        <rect x="4" y="26" width="18" height="18" rx="3" opacity="0.55" />
        <rect x="26" y="26" width="18" height="18" rx="3" opacity="0.8" />
      </g></svg>
    </div>
    <h1>Tessera</h1>
    <p class="vault-picker-tagline">Your notes, as plain Markdown files.</p>
  </div>

  {#if error}<div class="vault-picker-error" role="alert">{error}</div>{/if}

  <div class="vault-picker-actions">
    <button class="mod-cta" onclick={pick}><Icon name="folder-open" /> Open folder as vault</button>
  </div>

  {#if recent.length}
    <div class="vault-picker-recent">
      <div class="vault-picker-recent-title">Recent vaults</div>
      {#each recent as v (v.path)}
        <div class="recent-vaults-list-item" role="button" tabindex="0" onclick={() => onOpen(v.path)} onkeydown={(e) => e.key === "Enter" && onOpen(v.path)}>
          <div class="recent-vaults-list-item-name">{v.name}</div>
          <div class="recent-vaults-list-item-path">{v.path}</div>
          <button class="clickable-icon" aria-label="Remove from list" onclick={(e) => { e.stopPropagation(); void remove(v); }}><Icon name="x" size={14} /></button>
        </div>
      {/each}
    </div>
  {/if}
</div>
