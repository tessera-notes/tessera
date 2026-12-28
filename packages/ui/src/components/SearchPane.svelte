<script lang="ts">
  import { searchVault, type FileResult } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app, query = $bindable("") }: { app: TesseraApp; query?: string } = $props();
  let input: HTMLInputElement | undefined = $state();
  let results = $state.raw<FileResult[]>([]);
  let searching = $state(false);
  let collapsed = $state<Record<string, boolean>>({});
  let showHelp = $state(false);
  /** The "Aa" toggle: case-sensitive search (Tessera's match-case: operator). */
  let matchCase = $state(false);

  $effect(() => {
    void app.focusSearch;
    input?.focus();
    input?.select();
  });

  // Re-run when the query or vault changes, debounced.
  $effect(() => {
    const typed = query.trim();
    const q = typed && matchCase ? `match-case: ${typed}` : typed;
    void app.treeVersion;
    const signal = { aborted: false };
    const timer = setTimeout(async () => {
      if (!q) {
        results = [];
        return;
      }
      searching = true;
      const found: FileResult[] = [];
      await searchVault(app.vault, app.metadataCache, q, (r) => {
        found.push(r);
        if (found.length % 20 === 0) results = [...found];
      }, signal);
      if (!signal.aborted) {
        results = found;
        searching = false;
      }
    }, 200);
    return () => {
      signal.aborted = true;
      clearTimeout(timer);
    };
  });

  function lines(r: FileResult) {
    const out: { from: number; before: string; hit: string; after: string }[] = [];
    let lastLine = -1;
    for (const [a, b] of r.match.content) {
      const start = r.content.lastIndexOf("\n", a - 1) + 1;
      if (start === lastLine) continue;
      lastLine = start;
      let end = r.content.indexOf("\n", b);
      if (end < 0) end = r.content.length;
      out.push({
        from: a,
        before: r.content.slice(Math.max(start, a - 60), a),
        hit: r.content.slice(a, Math.min(b, end)),
        after: r.content.slice(Math.min(b, end), Math.min(end, b + 100)),
      });
      if (out.length >= 10) break;
    }
    return out;
  }

  async function openAt(r: FileResult, from: number | null, e: MouseEvent) {
    await app.workspace.openFile(r.file, { newLeaf: e.ctrlKey || e.metaKey });
    if (from !== null) app.workspace.activeMarkdownView?.scrollToOffset(from);
  }

  const HELP: [string, string][] = [["file:", "match file name"], ["path:", "match file path"], ["content:", "match content only"], ["tag:", "search for tags"], ["line:", "terms on the same line"], ["section:", "terms in the same section"], ["task:", "search tasks"], ["task-todo:", "unfinished tasks"], ["task-done:", "finished tasks"], ["match-case:", "case-sensitive"], ["[property]", "has a property"], ["[property:value]", "property value"], ['"a b"', "exact phrase"], ["a OR b", "either term"], ["-term", "exclude"], ["/regex/", "regular expression"]];

  const total = $derived(results.reduce((n, r) => n + r.match.content.length, 0));
</script>

<div class="workspace-leaf-content" data-type="search">
  <!-- Laid out as Obsidian's search: the box with its clear and match-case buttons, then a menu. -->
  <div class="search-row">
    <div class="search-input-container global-search-input-container">
      <input type="search" class="search-input" placeholder="Search..." spellcheck="false" bind:value={query} bind:this={input}
        onkeydown={(e) => e.key === "Escape" && (query = "")} />
      {#if query}
        <div class="search-input-clear-button" role="button" tabindex="0" aria-label="Clear search" onclick={() => { query = ""; input?.focus(); }} onkeydown={(e) => e.key === "Enter" && (query = "")}></div>
      {/if}
      <div class="input-right-decorator clickable-icon" class:is-active={matchCase} role="button" tabindex="0" aria-label="Match case" aria-pressed={matchCase}
        onclick={() => (matchCase = !matchCase)} onkeydown={(e) => e.key === "Enter" && (matchCase = !matchCase)}><Icon name="case-sensitive" /></div>
    </div>
    <button class="clickable-icon nav-action-button" aria-label="Search help" onclick={() => (showHelp = !showHelp)}><Icon name="ellipsis" /></button>
  </div>
  {#if showHelp}
    <div class="search-help">
      {#each HELP as [op, desc] (op)}
        <div class="search-help-item" role="button" tabindex="0" onclick={() => { query = (query ? query + " " : "") + (op.endsWith(":") ? op : ""); input?.focus(); }} onkeydown={() => {}}>
          <span class="search-help-op">{op}</span> <span>{desc}</span>
        </div>
      {/each}
    </div>
  {/if}
  {#if query.trim()}
    <div class="search-results-info">
      <div class="search-results-result-count">
        {#if searching}Searching...{:else}{total} {total === 1 ? "result" : "results"}{/if}
      </div>
    </div>
  {/if}
  <div class="search-result-container mod-global-search">
    <div class="search-results-children">
      {#each results as r (r.file.path)}
        <div class="tree-item search-result">
          <div class="tree-item-self search-result-file-title is-clickable" role="button" tabindex="0"
            onclick={(e) => void openAt(r, null, e)} onkeydown={() => {}}>
            <div class="tree-item-icon collapse-icon" class:is-collapsed={collapsed[r.file.path]} role="button" tabindex="-1"
              onclick={(e) => { e.stopPropagation(); collapsed[r.file.path] = !collapsed[r.file.path]; }} onkeydown={() => {}}><Icon name="chevron-down" size={10} /></div>
            <div class="tree-item-inner">{r.file.basename}</div>
            {#if r.match.content.length}<div class="tree-item-flair-outer"><span class="tree-item-flair">{r.match.content.length}</span></div>{/if}
          </div>
          {#if !collapsed[r.file.path] && r.match.content.length}
            <div class="search-result-file-matches">
              {#each lines(r) as l (l.from)}
                <div class="search-result-file-match tappable" role="button" tabindex="0" onclick={(e) => void openAt(r, l.from, e)} onkeydown={() => {}}>
                  <span>{l.before}</span><span class="search-result-file-matched-text">{l.hit}</span><span>{l.after}</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>
