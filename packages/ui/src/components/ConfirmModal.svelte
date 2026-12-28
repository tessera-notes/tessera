<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  let { app }: { app: TesseraApp } = $props();
  import Icon from "./Icon.svelte";
  let button: HTMLButtonElement | undefined = $state();
  let dontAsk = $state(false);
  $effect(() => {
    if (app.confirmRequest) {
      dontAsk = false;
      button?.focus();
    }
  });
</script>

{#if app.confirmRequest}
  {@const req = app.confirmRequest}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation" onclick={() => req.resolve(false)}></div>
    <div class="modal mod-confirmation" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <button class="modal-close-button clickable-icon" aria-label="Close" onclick={() => req.resolve(false)}><Icon name="x" /></button>
      <div class="modal-title" id="confirm-title">{req.title}</div>
      <div class="modal-content"><p>{req.message}</p>{#each req.details ?? [] as d (d.text)}<p class:mod-warning={d.warning}>{d.text}</p>{/each}</div>
      <div class="modal-button-container">
        {#if req.dontAskAgain}
          <label class="mod-checkbox"><input type="checkbox" bind:checked={dontAsk} />Don't ask again</label>
        {/if}
        <button onclick={() => req.resolve(false)}>Cancel</button>
        <button class="mod-cta" class:mod-warning={req.destructive} bind:this={button}
          onclick={() => { req.dontAskAgain?.(dontAsk); req.resolve(true); }}>{req.confirmText}</button>
      </div>
    </div>
  </div>
{/if}
