<script lang="ts">
  import { fuzzyMatch, highlightParts } from "../fuzzy";
  let { text, query }: { text: string; query: string } = $props();
  const parts = $derived(highlightParts(text, fuzzyMatch(query, text)?.matches ?? []));
</script>

{#each parts as p, i (i)}{#if p.hit}<span class="suggestion-highlight">{p.text}</span>{:else}{p.text}{/if}{/each}
