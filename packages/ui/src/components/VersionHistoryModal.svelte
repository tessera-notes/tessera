<script lang="ts">
  import type { Snapshot, TFile } from "@tessera-notes/core";
  import { untrack } from "svelte";
  import type { TesseraApp } from "../app.svelte";
  import { ACCESS_NOTICE } from "../sync/access-notice";
  import { describeError, type VersionRow } from "../sync/sync-controller.svelte";
  import { textOf } from "../sync/keep-current";
  import DiffPreview from "./DiffPreview.svelte";
  import Icon from "./Icon.svelte";
  import VersionAuthor from "./VersionAuthor.svelte";

  let { app, file, onClose }: { app: TesseraApp; file: TFile; onClose: () => void } = $props();

  /** What the preview shows: a server version or a local snapshot. */
  interface Preview {
    source: VersionRow | Snapshot;
    label: "version" | "snapshot";
    /** Null while loading, or when it cannot be read. */
    bytes: Uint8Array | null;
    problem: string | null;
  }

  const path = untrack(() => file.path);
  /** Undefined while loading, null for a file never synced. */
  let versions = $state.raw<VersionRow[] | null | undefined>(undefined);
  let snapshots = $state.raw<Snapshot[]>([]);
  let preview = $state.raw<Preview | null>(null);
  let current = $state.raw<string | null>(null);
  let error = $state<string | null>(null);
  let restoring = $state(false);

  const access = $derived(app.sync.access);
  const text = $derived(preview?.bytes ? textOf(preview.bytes) : null);

  async function load() {
    // Unsaved typing belongs to the current file compared against.
    await app.workspace.flushAll();
    current = await app.vault.read(file).catch(() => null);
    snapshots = (await app.recovery?.list(path)) ?? [];
    try {
      versions = await app.sync.history(path);
    } catch (e) {
      versions = [];
      error = describeError(e);
    }
  }
  void untrack(load);

  async function showVersion(v: VersionRow) {
    const shown: Preview = { source: v, label: "version", bytes: null, problem: null };
    preview = shown;
    if (!v.verified || v.deleted) {
      preview = { ...shown, problem: v.verified ? "This version is the deletion of the file." : "Could not be verified" };
      return;
    }
    let done: Preview;
    try {
      done = { ...shown, bytes: await app.sync.versionContent(v) };
    } catch (e) {
      done = { ...shown, problem: describeError(e) };
    }
    // Another entry may have been picked meanwhile.
    if (preview === shown) preview = done;
  }

  function showSnapshot(s: Snapshot) {
    preview = { source: s, label: "snapshot", bytes: new TextEncoder().encode(s.content), problem: null };
  }

  async function restore() {
    const bytes = preview?.bytes;
    if (!bytes) return;
    const label = preview!.label;
    restoring = true;
    try {
      const where = await app.sync.keptWhere(file);
      if (!(await app.confirm("Restore version", `Replace the current content of "${file.path}" with this ${label}? ${where}`, "Restore"))) return;
      const kept = await app.sync.restoreVersion(file, bytes);
      app.notice(`Restored "${file.path}".${kept && "trash" in kept ? ` The previous content is in "${kept.trash}".` : ""}`, 8000);
      onClose();
    } catch (e) {
      error = describeError(e);
    } finally {
      restoring = false;
    }
  }

  const when = (ms: number) => new Date(ms).toLocaleString();
  const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && !app.confirmRequest && onClose()} />

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation" onclick={onClose}></div>
  <div class="modal mod-file-recovery mod-version-history" role="dialog" aria-modal="true" aria-label="Version history">
    <button class="modal-close-button" aria-label="Close" onclick={onClose}><Icon name="x" /></button>
    <div class="modal-title">Version history: {path}</div>
    {#if error}<div class="sync-error" role="alert">{error}</div>{/if}
    <div class="file-recovery-body">
      <div class="file-recovery-files">
        <div class="history-meta">Synced versions</div>
        {#if versions === undefined}
          <div class="pane-empty">Loading...</div>
        {:else if versions === null}
          <div class="pane-empty">This file has not been synced yet</div>
        {:else}
          {#each versions as v (v.version)}
            <div class={["history-entry version-entry is-clickable", { "is-unverified": !v.verified, "is-active": preview?.source === v }]}
              role="button" tabindex="0" onclick={() => void showVersion(v)} onkeydown={(e) => e.key === "Enter" && void showVersion(v)}>
              <div>{when(v.time)} <span class="history-meta">(as reported by the server)</span></div>
              <div class="history-meta">{v.deleted ? "Deleted" : size(v.size)}{v.path && v.path !== path ? `, as ${v.path}` : ""}</div>
              <VersionAuthor version={v} />
              {#if !v.verified}<div class="history-meta">Could not be verified</div>{/if}
            </div>
          {/each}
        {/if}
      </div>
      <div class="file-recovery-snapshots">
        <div class="history-meta">Snapshots on this device</div>
        {#each snapshots as s (s.ts)}
          <div class={["history-entry snapshot-entry is-clickable", { "is-active": preview?.source === s }]} role="button" tabindex="0"
            onclick={() => showSnapshot(s)} onkeydown={(e) => e.key === "Enter" && showSnapshot(s)}>{when(s.ts)}</div>
        {:else}
          <div class="pane-empty">No snapshots.</div>
        {/each}
      </div>
      <div class="file-recovery-preview">
        {#if preview}
          {#if preview.problem}
            <div class="file-recovery-legend">{preview.problem}</div>
          {:else if !preview.bytes}
            <div class="file-recovery-legend">Loading...</div>
          {:else if text === null}
            <div class="file-recovery-legend">Not a text file ({size(preview.bytes.length)}), so there is no line comparison.</div>
          {:else}
            <DiffPreview {current} other={text} label={preview.label} />
          {/if}
          {#if access !== "edit"}<div class="file-recovery-legend version-readonly">{ACCESS_NOTICE[access]}</div>{/if}
          <div class="modal-button-container">
            <button class="mod-cta" disabled={access !== "edit" || !preview.bytes || restoring} onclick={restore}>Restore</button>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>
