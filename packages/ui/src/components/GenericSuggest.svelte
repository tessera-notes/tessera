<script lang="ts">
  import type { SuggestRequest, TesseraApp } from "../app.svelte";
  import { fuzzyMatch } from "../fuzzy";
  import Highlight from "./Highlight.svelte";
  import SuggestModal from "./SuggestModal.svelte";

  let { app, req }: { app: TesseraApp; req: SuggestRequest } = $props();
  type Item = SuggestRequest["items"][number];

  function getItems(q: string) {
    const list = q.trim()
      ? req.items
          .map((it) => ({ it, m: fuzzyMatch(q, it.title) }))
          .filter((x) => x.m)
          .sort((a, b) => b.m!.score - a.m!.score)
          .map((x) => x.it)
      : req.items;
    return list.map((it) => ({ key: it.key, value: it }));
  }
</script>

<SuggestModal placeholder={req.placeholder} {getItems} emptyText={req.emptyText} onClose={() => (app.suggest = null)} onChoose={(it: Item) => it?.run()}>
  {#snippet item(it: Item, q: string)}
    <div class="suggestion-content">
      <div class="suggestion-title"><Highlight text={it.title} query={q} /></div>
      {#if it.note}<div class="suggestion-note">{it.note}</div>{/if}
    </div>
  {/snippet}
</SuggestModal>
