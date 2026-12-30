<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  let { app }: { app: TesseraApp } = $props();
</script>

<div class="notice-container">
  {#each app.notices as n (n.id)}
    <div class="notice" role="status">
      {n.text}
      {#if n.action}
        {@const action = n.action}
        <button class="notice-action mod-cta" onclick={() => { action.run(); app.notices = app.notices.filter((x) => x.id !== n.id); }}>{action.label}</button>
      {/if}
    </div>
  {/each}
</div>
