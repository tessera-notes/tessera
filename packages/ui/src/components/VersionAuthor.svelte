<script lang="ts">
  import type { VersionRow } from "../sync/sync-controller.svelte";

  let { version }: { version: VersionRow } = $props();
</script>

<!-- The email is the server's word; the safety code comes from the keys that
     signed the version. -->
<div class="history-meta">
  {version.author.email ? `${version.author.email} (as reported by the server)` : `User ${version.author.userId}`}
</div>
{#if version.safetyCode}<div class="history-meta">Safety code: <span class="sync-safety-code">{version.safetyCode}</span></div>{/if}
