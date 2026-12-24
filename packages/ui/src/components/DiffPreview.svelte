<script lang="ts">
  import { diffLines } from "@tessera-notes/core";

  /** `other` against the current content (null: there is no current text). */
  let { current, other, label }: { current: string | null; other: string; label: string } = $props();

  const diff = $derived(current !== null ? diffLines(current, other) : null);
</script>

{#if diff}
  <div class="file-recovery-legend"><span class="diff-removed">only in current file</span> <span class="diff-added">only in {label}</span></div>
  <pre class="file-recovery-diff">{#each diff as part, i (i)}<span class:diff-added={part.op === 1} class:diff-removed={part.op === -1}>{part.text}</span>{/each}</pre>
{:else}
  <div class="file-recovery-legend">The file no longer exists. Content of the {label}:</div>
  <pre class="file-recovery-diff">{other}</pre>
{/if}
