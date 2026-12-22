<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import type { Command } from "../commands";
  import { fuzzyMatch } from "../fuzzy";
  import Highlight from "./Highlight.svelte";
  import SuggestModal from "./SuggestModal.svelte";

  let { app }: { app: TesseraApp } = $props();
  const all = app.commands.list().filter((c) => c.id !== "command-palette:open");

  function getItems(q: string) {
    if (!q.trim()) return all.map((c) => ({ key: c.id, value: c }));
    return all
      .map((c) => ({ c, m: fuzzyMatch(q, c.name) }))
      .filter((x) => x.m)
      .sort((a, b) => b.m!.score - a.m!.score)
      .map((x) => ({ key: x.c.id, value: x.c }));
  }
</script>

<SuggestModal
  placeholder="Type a command..."
  {getItems}
  onClose={() => (app.prompt = null)}
  onChoose={(c: Command) => c && app.commands.execute(c.id)}
  instructions={[["\u2191\u2193", "to navigate"], ["\u21b5", "to use"], ["esc", "to dismiss"]]}
  emptyText="No commands found."
>
  {#snippet item(c: Command, q: string)}
    <div class="suggestion-content"><div class="suggestion-title"><Highlight text={c.name} query={q} /></div></div>
    <div class="suggestion-aux">
      {#each app.commands.format(c.id) as k (k)}<kbd class="suggestion-hotkey">{k}</kbd>{/each}
    </div>
  {/snippet}
</SuggestModal>
