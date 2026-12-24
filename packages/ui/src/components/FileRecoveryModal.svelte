<script lang="ts">
  import type { Snapshot } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import { ACCESS_NOTICE } from "../sync/access-notice";
  import DiffPreview from "./DiffPreview.svelte";
  import Icon from "./Icon.svelte";

  let { app, onClose, initialPath = null }: { app: TesseraApp; onClose: () => void; initialPath?: string | null } = $props();

  let paths = $state<string[]>([]);
  let filter = $state("");
  let path = $state<string | null>(initialPath);
  let snapshots = $state<Snapshot[]>([]);
  let selected = $state<Snapshot | null>(null);
  let current = $state<string | null>(null);

  $effect(() => {
    void app.recovery?.paths().then((p) => (paths = p));
  });
  $effect(() => {
    const p = path;
    selected = null;
    snapshots = [];
    if (!p) return;
    void app.recovery?.list(p).then((s) => {
      snapshots = s;
      selected = s[0] ?? null;
    });
    const file = app.vault.getFileByPath(p);
    current = null;
    if (file) void app.vault.read(file).then((t) => (current = t));
  });

  const shown = $derived(paths.filter((p) => p.toLowerCase().includes(filter.toLowerCase())));
  const access = $derived(app.sync.access);

  async function restore() {
    if (!selected || !path) return;
    const ok = await app.confirm("Restore snapshot", `Replace the current content of "${path}" with this snapshot? The current version is kept as a snapshot too.`, "Restore");
    if (!ok) return;
    await app.workspace.flushAll();
    const file = app.vault.getFileByPath(path);
    if (file) {
      await app.recovery?.snapshotContent(path, await app.vault.read(file), true);
      await app.vault.modify(file, selected.content);
      await app.workspace.reload(file);
    } else {
      await app.vault.create(path, selected.content);
    }
    app.notice(`Restored "${path}".`);
    onClose();
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && !app.confirmRequest && onClose()} />

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation" onclick={onClose}></div>
  <div class="modal mod-file-recovery" role="dialog" aria-modal="true" aria-label="File recovery">
    <button class="modal-close-button" aria-label="Close" onclick={onClose}><Icon name="x" /></button>
    <div class="modal-title">File recovery</div>
    <div class="file-recovery-body">
      <div class="file-recovery-files">
        <input type="text" placeholder="Filter notes..." bind:value={filter} />
        {#each shown as p (p)}
          <div class="tree-item-self is-clickable" class:is-active={p === path} role="button" tabindex="0" onclick={() => (path = p)} onkeydown={(e) => e.key === "Enter" && (path = p)}>
            <div class="tree-item-inner">{p}</div>
          </div>
        {:else}
          <div class="pane-empty">No snapshots yet.</div>
        {/each}
      </div>
      <div class="file-recovery-snapshots">
        {#each snapshots as s (s.ts)}
          <div class="tree-item-self is-clickable" class:is-active={s === selected} role="button" tabindex="0" onclick={() => (selected = s)} onkeydown={() => {}}>
            <div class="tree-item-inner">{new Date(s.ts).toLocaleString()}</div>
          </div>
        {/each}
      </div>
      <div class="file-recovery-preview">
        {#if selected}
          <DiffPreview {current} other={selected.content} label="snapshot" />
          {#if access !== "edit"}<div class="file-recovery-legend">{ACCESS_NOTICE[access]}</div>{/if}
          <div class="modal-button-container">
            <button onclick={() => void navigator.clipboard.writeText(selected!.content)}>Copy to clipboard</button>
            <button class="mod-cta" disabled={access !== "edit"} onclick={restore}>Restore</button>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>
