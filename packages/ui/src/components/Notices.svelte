<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  let { app }: { app: TesseraApp } = $props();
</script>

<div class="notice-container">
  {#each app.notices as n (n.id)}
    <div class="notice" role="status">{n.text}</div>
  {/each}
</div>
