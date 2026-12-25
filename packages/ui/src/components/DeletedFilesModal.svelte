<script lang="ts">
  import { untrack } from "svelte";
  import type { TesseraApp } from "../app.svelte";
  import { ACCESS_NOTICE } from "../sync/access-notice";
  import { describeError, type DeletedRow } from "../sync/sync-controller.svelte";
  import Icon from "./Icon.svelte";
  import VersionAuthor from "./VersionAuthor.svelte";

  let { app, onClose }: { app: TesseraApp; onClose: () => void } = $props();

  /** Null while loading. */
  let files = $state.raw<DeletedRow[] | null>(null);
  let error = $state<string | null>(null);
  let restoring = $state(false);

  const access = $derived(app.sync.access);

  async function load() {
    try {
      files = await app.sync.deleted();
    } catch (e) {
      files = [];
      error = describeError(e);
    }
  }
  void untrack(load);

  async function restore(d: DeletedRow) {
    restoring = true;
    error = null;
    try {
      const path = await app.sync.restoreDeleted(d);
      files = (files ?? []).filter((f) => f !== d);
      app.notice(`Restored "${path}".`);
    } catch (e) {
      error = describeError(e);
    } finally {
      restoring = false;
    }
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && !app.confirmRequest && onClose()} />

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation" onclick={onClose}></div>
  <div class="modal mod-deleted-files" role="dialog" aria-modal="true" aria-label="Deleted files">
    <button class="modal-close-button" aria-label="Close" onclick={onClose}><Icon name="x" /></button>
    <div class="modal-title">Deleted files</div>
    {#if error}<div class="sync-error" role="alert">{error}</div>{/if}
    {#if access !== "edit"}<div class="history-meta version-readonly">{ACCESS_NOTICE[access]}</div>{/if}
    <div class="deleted-list">
      {#if files === null}
        <div class="pane-empty">Loading...</div>
      {:else}
        {#each files as d (d.fileId)}
          <div class="deleted-entry">
            <div class="deleted-entry-info">
              <div>{d.path}</div>
              <div class="history-meta">Deleted {new Date(d.deletedAt).toLocaleString()} (as reported by the server) by:</div>
              <VersionAuthor version={d.deletion} />
            </div>
            <button disabled={access !== "edit" || restoring} onclick={() => void restore(d)}>Restore</button>
          </div>
        {:else}
          <div class="pane-empty">No deleted files.</div>
        {/each}
      {/if}
    </div>
  </div>
</div>
