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
  };
  const ICON: Record<string, string> = {
    idle: "cloud",
    syncing: "refresh-cw",
    offline: "cloud-off",
    error: "alert-triangle",
    "signed-out": "log-out",
    removed: "user-x",
  };
  const state = $derived(sync.uiState);
</script>

{#if state !== "off"}
  <div class="status-bar-item mod-clickable sync-status" data-state={state} data-role={sync.status.role ?? ""} role="button" tabindex="0"
    aria-label={`Sync: ${LABEL[state]}`} title={`Sync: ${LABEL[state]}`}
    onclick={() => (sync.panelOpen = !sync.panelOpen)} onkeydown={(e) => e.key === "Enter" && (sync.panelOpen = !sync.panelOpen)}>
    <Icon name={ICON[state] ?? "cloud"} />
    {#if state === "syncing" && sync.status.pending > 0}<span class="sync-count">{sync.status.pending}</span>{/if}
  </div>
{/if}
