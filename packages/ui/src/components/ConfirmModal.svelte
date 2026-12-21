<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  let { app }: { app: TesseraApp } = $props();
  let button: HTMLButtonElement | undefined = $state();
  $effect(() => {
    if (app.confirmRequest) button?.focus();
  });
</script>

{#if app.confirmRequest}
  {@const req = app.confirmRequest}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation" onclick={() => req.resolve(false)}></div>
    <div class="modal mod-confirmation" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <div class="modal-title" id="confirm-title">{req.title}</div>
      <div class="modal-content">{req.message}</div>
      <div class="modal-button-container">
        <button class="mod-cta" class:mod-warning={req.confirmText === "Delete"} bind:this={button} onclick={() => req.resolve(true)}>{req.confirmText}</button>
        <button onclick={() => req.resolve(false)}>Cancel</button>
      </div>
    </div>
  </div>
{/if}
