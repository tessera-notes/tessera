<script lang="ts">
  // The phone tab switcher, laid out as Obsidian's: tab cards with a small
  // preview of each note, filled from the bottom, and the controls in a bar
  // at the foot of the screen.
  import type { TesseraApp } from "../app.svelte";
  import type { Leaf } from "../workspace.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;
  const leaves = $derived((void ws.version, ws.leaves));
  const close = () => (app.tabSwitcherOpen = false);

  $effect(() => app.backStack.push(close));

  /** A scaled, inert copy of the tab's view as it looks now. */
  function preview(node: HTMLElement, leaf: Leaf) {
    const copy = leaf.view.containerEl.cloneNode(true) as HTMLElement;
    copy.setAttribute("inert", "");
    copy.style.display = "flex";
    copy.querySelectorAll("[contenteditable]").forEach((e) => e.removeAttribute("contenteditable"));
    node.append(copy);
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && close()} />

<div class="mobile-tab-switcher" role="dialog" aria-modal="true" aria-label="Tabs">
  <div class="mobile-tab-list">
    {#each leaves as leaf (leaf.id)}
      <div class="mobile-tab" class:is-active={leaf.id === ws.activeId}>
        <div class="mobile-tab-preview-container" role="button" tabindex="0"
          onclick={() => { ws.setActive(leaf); close(); }} onkeydown={(e) => e.key === "Enter" && (ws.setActive(leaf), close())}>
          <div class="mobile-tab-preview" use:preview={leaf}></div>
          <button class="clickable-icon mobile-tab-close" aria-label="Close tab" onclick={(e) => { e.stopPropagation(); void ws.closeLeaf(leaf); }}><Icon name="x" size={18} /></button>
        </div>
        <div class="mobile-tab-title">{leaf.title}</div>
      </div>
    {/each}
  </div>
  <div class="mobile-tab-switcher-footer">
    <button class="clickable-icon" aria-label="New tab" onclick={() => { ws.newTab(ws.activeGroup); close(); }}><Icon name="plus" size={24} /></button>
    <div class="mobile-tab-switcher-title">{leaves.length} {leaves.length === 1 ? "tab" : "tabs"}</div>
    <button class="mobile-tab-switcher-done" onclick={close}>Done</button>
  </div>
</div>
