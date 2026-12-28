<script lang="ts">
  import type { Platform } from "../platform";
  import { validateVaultName } from "../vault-create";
  import Icon from "./Icon.svelte";

  let {
    platform,
    onBack,
    onCreated,
  }: { platform: Platform; onBack: () => void; onCreated: (path: string) => void } = $props();

  let name = $state("");
  let parent = $state<string | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let touched = $state(false);
  const problem = $derived(validateVaultName(name, platform.os));

  $effect(() => {
    void platform.documentsPath?.().then((d) => (parent ??= d));
  });

  async function browse() {
    const p = await platform.pickParentFolder?.();
    if (p) parent = p;
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    touched = true;
    if (problem || !parent || busy) return;
    busy = true;
    error = null;
    try {
      onCreated(await platform.createVault!(parent, name.trim()));
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<form class="start-page-card start-page-create" onsubmit={create}>
  <div class="start-page-create-header">
    <button type="button" class="clickable-icon" aria-label="Back" onclick={onBack}><Icon name="arrow-left" size={18} /></button>
    <div class="start-page-row-name">Create local vault</div>
  </div>
  <div class="start-page-row">
    <div class="start-page-row-info">
      <label class="start-page-row-name" for="new-vault-name">Vault name</label>
      <div class="start-page-row-desc">Pick a name for your vault.</div>
    </div>
    <!-- svelte-ignore a11y_autofocus -->
    <input id="new-vault-name" type="text" placeholder="Vault name" autofocus bind:value={name} oninput={() => { touched = true; error = null; }} />
  </div>
  <div class="start-page-row">
    <div class="start-page-row-info">
      <div class="start-page-row-name">Location</div>
      <div class="start-page-row-desc start-page-location" title={parent ?? ""}>{parent ?? "..."}</div>
    </div>
    {#if platform.pickParentFolder}<button type="button" onclick={() => void browse()}>Browse</button>{/if}
  </div>
  {#if (touched && problem) || error}
    <div class="start-page-error" role="alert">{error ?? problem}</div>
  {/if}
  <div class="start-page-create-actions">
    <button type="submit" class="mod-cta" disabled={!!problem || !parent || busy}>Create</button>
  </div>
</form>
