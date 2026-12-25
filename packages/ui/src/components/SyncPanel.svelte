<script lang="ts">
  import type { TesseraApp } from "../app.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  const VERB: Record<string, string> = {
    upload: "Uploaded",
    download: "Downloaded",
    delete: "Deleted",
    rename: "Moved",
    conflict: "Conflict copy",
    warning: "Warning:",
  };
  const time = (t: number) => new Date(t).toLocaleTimeString();
</script>

{#if sync.panelOpen}
  <div class="sync-panel" role="dialog" aria-label="Sync">
    <div class="sync-panel-header">
      <span>Sync</span>
      <button class="clickable-icon" aria-label="Sync now" onclick={() => void sync.syncNow()}>Sync now</button>
      <button class="clickable-icon" aria-label="Close" onclick={() => (sync.panelOpen = false)}>×</button>
    </div>
    {#if sync.uiState === "signed-out"}
      <p class="sync-panel-note">Signed out. Open Settings, Sync to log in again.</p>
    {:else if sync.uiState === "offline"}
      <p class="sync-panel-note">Offline. Changes are kept and sync when the server is reachable.</p>
    {:else if sync.uiState === "removed"}
      <p class="sync-panel-note sync-removed-note">You were removed from this vault; your files here stay as they are</p>
    {/if}
    {#if sync.uiState !== "removed" && sync.access === "pending"}
      <p class="sync-panel-note sync-pending-note">Waiting for the owner to approve</p>
    {/if}
    {#if sync.sharingWarnings.length}
      <div class="sync-panel-section">Sharing</div>
      {#each sync.sharingWarnings as w}
        <div class="sync-panel-row sync-error-row sync-sharing-warning">
          <span class="sync-activity-time">{time(w.time)}</span> {w.message}
          {#if w.oldCode !== undefined || w.newCode !== undefined}
            <div>Pinned safety code: {w.oldCode ?? "none"}. Safety code now: {w.newCode ?? "unknown"}.</div>
          {/if}
        </div>
      {/each}
    {/if}
    {#if sync.status.errors.length}
      <div class="sync-panel-section">Errors</div>
      {#each sync.status.errors as e}<div class="sync-panel-row sync-error-row">{e.path ? `${e.path}: ` : ""}{e.message}</div>{/each}
    {/if}
    {#if sync.rejected.length}
      <div class="sync-panel-section">Rejected changes</div>
      <p class="sync-panel-note">These changes failed a signature or key check and were not applied.</p>
      {#each sync.rejected as r}<div class="sync-panel-row">Change {r.seq}: {r.reason}</div>{/each}
    {/if}
    {#if sync.conflicts.length}
      <div class="sync-panel-section">Conflict copies</div>
      {#each sync.conflicts as c}<div class="sync-panel-row">{c.copyPath}</div>{/each}
    {/if}
    <div class="sync-panel-section">Recent activity</div>
    {#if sync.activity.length === 0}
      <div class="sync-panel-row">Nothing yet.</div>
    {:else}
      {#each sync.activity.slice(0, 50) as a}
        <div class="sync-panel-row sync-activity"><span class="sync-activity-time">{time(a.time)}</span> {VERB[a.kind]} {a.message ?? a.path}</div>
      {/each}
    {/if}
  </div>
{/if}
