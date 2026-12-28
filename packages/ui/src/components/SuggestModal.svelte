<script lang="ts" module>
  export interface Suggestion<V> {
    key: string;
    value: V;
  }
</script>

<script lang="ts" generics="T">
  import type { Snippet } from "svelte";

  let {
    placeholder,
    getItems,
    onChoose,
    onClose,
    item,
    instructions = [],
    emptyText = "No matches.",
  }: {
    placeholder: string;
    getItems: (query: string) => Suggestion<T>[];
    onChoose: (value: T, e: KeyboardEvent | MouseEvent, query: string) => void;
    onClose: () => void;
    item: Snippet<[T, string]>;
    instructions?: [string, string][];
    emptyText?: string;
  } = $props();

  let query = $state("");
  let selected = $state(0);
  let input: HTMLInputElement | undefined = $state();
  let results: HTMLDivElement | undefined = $state();
  const items = $derived(getItems(query));

  $effect(() => {
    input?.focus();
  });
  $effect(() => {
    void query;
    selected = 0;
  });
  $effect(() => {
    const el = results?.children[selected] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  });

  function choose(i: number, e: KeyboardEvent | MouseEvent) {
    const it = items[i];
    onClose();
    if (it) onChoose(it.value, e, query);
    else onChoose(undefined as T, e, query);
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      selected = Math.min(items.length - 1, selected + 1);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      selected = Math.max(0, selected - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(selected, e);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }
</script>

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation" onclick={onClose}></div>
  <div class="prompt" role="dialog" aria-modal="true">
    <div class="prompt-input-container">
      <input class="prompt-input" type="text" spellcheck="false" enterkeyhint="go" {placeholder} bind:value={query} bind:this={input} onkeydown={onKey} />
      {#if query}
        <div class="search-input-clear-button" role="button" tabindex="-1" aria-label="Clear" onclick={() => { query = ""; input?.focus(); }} onkeydown={() => {}}></div>
      {/if}
    </div>
    <div class="prompt-results" role="listbox" bind:this={results}>
      {#each items as it, i (it.key)}
        <div
          class="suggestion-item mod-complex"
          class:is-selected={i === selected}
          role="option"
          tabindex="-1"
          aria-selected={i === selected}
          onmousemove={() => (selected = i)}
          onclick={(e) => choose(i, e)}
          onkeydown={() => {}}
        >
          {@render item(it.value, query)}
        </div>
      {:else}
        <div class="suggestion-empty">{emptyText}</div>
      {/each}
    </div>
    {#if instructions.length}
      <div class="prompt-instructions">
        {#each instructions as [cmd, text] (cmd)}
          <div class="prompt-instruction"><span class="prompt-instruction-command">{cmd}</span><span>{text}</span></div>
        {/each}
      </div>
    {/if}
  </div>
</div>
