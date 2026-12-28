<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  const LABEL: Record<string, string> = {
    idle: "Synced",
    syncing: "Syncing",
    offline: "Offline",
    error: "Sync error",
    "signed-out": "Signed out",
    removed: "Removed from this vault",
    restored: "Server restored from a backup",
    gone: "Not on the server any more",
    "log-in": "Log in to sync",
  };
  const ICON: Record<string, string> = {
    idle: "cloud",
    syncing: "refresh-cw",
    offline: "cloud-off",
    error: "alert-triangle",
    "signed-out": "log-out",
    removed: "user-x",
    restored: "history",
    gone: "cloud-off",
    "log-in": "log-in",
  };
  const state = $derived(sync.uiState);
  const LOG_IN = "Log in to sync";

  function activate() {
    if (state === "log-in") sync.openLogIn();
    else sync.panelOpen = !sync.panelOpen;
  }
</script>

{#if state === "off"}
  <!-- Not set up: an icon that opens Sync settings, as Obsidian's status bar has. -->
  <div class="status-bar-item mod-clickable sync-status plugin-sync" data-state="off" role="button" tabindex="0" aria-label="Set up Sync" title="Set up Sync"
    onclick={() => sync.openLogIn()} onkeydown={(e) => e.key === "Enter" && sync.openLogIn()}>
    <span class="status-bar-item-icon"><Icon name="refresh-cw" size={16} /></span>
  </div>
{:else}
  <div class="status-bar-item mod-clickable sync-status" data-state={state} data-role={sync.status.role ?? ""} role="button" tabindex="0"
    aria-label={state === "log-in" ? LOG_IN : `Sync: ${LABEL[state]}`} title={state === "log-in" ? LOG_IN : `Sync: ${LABEL[state]}`}
    onclick={activate} onkeydown={(e) => e.key === "Enter" && activate()}>
    <Icon name={ICON[state] ?? "cloud"} />
    {#if state === "log-in"}<span class="sync-log-in">{LOG_IN}</span>{/if}
    {#if state === "syncing" && sync.status.pending > 0}<span class="sync-count">{sync.status.pending}</span>{/if}
  </div>
{/if}
