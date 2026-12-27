<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { SERVER_RESTORED_MESSAGE } from "@tessera-notes/sync";
  import { RECONNECT_WARNING, VAULT_GONE, type KeyNoticeRow } from "../sync/sync-controller.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  const who = (n: KeyNoticeRow) => n.email ?? `The user ${n.userId}`;

  async function remove(n: KeyNoticeRow) {
    const ok = await app.confirm(
      "Remove member",
      `Remove ${n.email ?? "this member"} from this vault? Do this if the key change was not theirs. The vault gets a new key that only the remaining members receive, so they cannot read anything written from now on. The copies already on their devices stay there.`,
      "Remove",
    );
    if (ok) await sync.removeMember(n.userId);
  }

  async function reconnect() {
    if (await app.confirm("Reconnect this vault", RECONNECT_WARNING, "Reconnect")) await sync.reconnect();
  }

  /** The restored message shows on its own, with its button. */
  const errors = $derived(sync.status.errors.filter((e) => !(e.path === "" && e.message === SERVER_RESTORED_MESSAGE)));

  const VERB: Record<string, string> = {
    upload: "Uploaded",
    download: "Downloaded",
    delete: "Deleted",
    rename: "Moved",
    conflict: "Conflict copy",
    warning: "Warning:",
  };
  const time = (t: number) => new Date(t).toLocaleTimeString();

  // Admins see the backups' warning: read afresh each time the panel opens.
  $effect(() => {
    if (sync.panelOpen && sync.isAdmin) void sync.refreshBackup();
  });
</script>

{#if sync.panelOpen}
  <div class="sync-panel" role="dialog" aria-label="Sync">
    <div class="sync-panel-header">
      <span>Sync</span>
      <button class="clickable-icon" aria-label="Sync now" onclick={() => void sync.syncNow()}>Sync now</button>
      <button class="clickable-icon" aria-label="Close" onclick={() => (sync.panelOpen = false)}>×</button>
    </div>
    {#if sync.foreignKeys}
      <div class="sync-error sync-foreign-keys" role="alert">{sync.foreignKeys}</div>
    {/if}
    {#if sync.backupWarning}
      <div class="sync-error sync-backup-warning" role="alert">{sync.backupWarning}. You see this as the server's admin: Settings, Sync shows the backups.</div>
    {/if}
    {#if sync.uiState === "signed-out"}
      <p class="sync-panel-note">Signed out. Open Settings, Sync to log in again.</p>
    {:else if sync.uiState === "offline"}
      <p class="sync-panel-note">Offline. Changes are kept and sync when the server is reachable.</p>
    {:else if sync.uiState === "removed"}
      <p class="sync-panel-note sync-removed-note">You were removed from this vault; your files here stay as they are</p>
    {:else if sync.uiState === "restored"}
      <div class="sync-panel-row sync-restored">
        {SERVER_RESTORED_MESSAGE}
        <div><button class="mod-cta" disabled={sync.busy} onclick={() => void reconnect()}>Reconnect</button></div>
      </div>
    {:else if sync.uiState === "gone"}
      <p class="sync-panel-note sync-vault-gone">{VAULT_GONE}. Open Settings, Sync to upload it as a new vault.</p>
    {/if}
    {#if sync.error && (sync.uiState === "restored" || sync.uiState === "gone")}<div class="sync-panel-row sync-error-row">{sync.error}</div>{/if}
    {#if sync.uiState !== "removed" && sync.uiState !== "gone" && sync.access === "pending"}
      <p class="sync-panel-note sync-pending-note">Waiting for the owner to approve</p>
    {/if}
    {#if sync.keyNotices.length}
      <div class="sync-panel-section">Key changes</div>
      {#each sync.keyNotices as n (`${n.userId}|${n.newCode}`)}
        <div class="sync-panel-row sync-key-notice">
          <span class="sync-activity-time">{time(n.at)}</span> {who(n)} changed keys after losing a device{n.email ? " (email as reported by the server)" : ""}.
          <div>Old safety code: <span class="sync-safety-code">{n.oldCode}</span>. New safety code: <span class="sync-safety-code">{n.newCode}</span>.</div>
          {#if sync.mayRemove(n.userId)}
            <div class="sync-key-notice-actions">
              <span class="sync-panel-note">Not them? Remove them from this vault.</span>
              <button class="mod-warning" disabled={sync.busy} onclick={() => void remove(n)}>Remove</button>
            </div>
          {/if}
        </div>
      {/each}
    {/if}
    {#if sync.sharingWarnings.length}
      <div class="sync-panel-section">Sharing</div>
      {#each sync.sharingWarnings as w}
        <div class="sync-panel-row sync-error-row sync-sharing-warning">
          <span class="sync-activity-time">{time(w.time)}</span> {w.message}
          {#if w.oldCode !== undefined || w.newCode !== undefined}
            <div>Pinned safety code: {w.oldCode ?? "none"}. Safety code now: {w.newCode ?? "unknown"}.</div>
          {/if}
          {#if w.confirm}
            <button class="sync-confirm-keys" disabled={sync.busy} onclick={() => void sync.confirmKeys(w)}>I checked the new safety code with them</button>
          {/if}
        </div>
      {/each}
    {/if}
    {#if errors.length}
      <div class="sync-panel-section">Errors</div>
      {#each errors as e}<div class="sync-panel-row sync-error-row">{e.path ? `${e.path}: ` : ""}{e.message}</div>{/each}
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
