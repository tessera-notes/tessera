<script lang="ts">
  // The view switcher at the foot of a phone drawer, as Obsidian's: a pill
  // naming the current view that opens the list of views, and a round
  // "More options" button.
  import type { MenuItem, TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let {
    app,
    tabs,
    active,
    onSelect,
    more = [],
    onSettings,
  }: {
    app: TesseraApp;
    tabs: { id: string; label: string; icon: string }[];
    active: string;
    onSelect: (id: string) => void;
    more?: MenuItem[];
    /** Native interface: the round Settings button at the right of the bar. */
    onSettings?: () => void;
  } = $props();
  const current = $derived(tabs.find((t) => t.id === active) ?? tabs[0]);

  function choose(e: MouseEvent) {
    app.showMenu(e, tabs.map((t) => ({ title: t.label, icon: t.icon, action: () => onSelect(t.id) })));
  }
</script>

<div class="workspace-drawer-tab-bar">
  <div class="workspace-drawer-tab-options">
    <div class="workspace-tab-header workspace-drawer-tab-select" role="button" tabindex="0" aria-label="Choose view"
      onclick={choose} onkeydown={(e) => (e.key === "Enter" || e.key === " ") && choose(e as unknown as MouseEvent)}>
      <div class="workspace-tab-header-inner">
        {#if current}<Icon name={current.icon} /><span class="workspace-drawer-tab-select-title">{current.label}</span>{/if}
        <span class="workspace-drawer-tab-select-chevron"><Icon name="chevrons-up-down" size={16} /></span>
      </div>
    </div>
  </div>
  {#if more.length}
    <button class="clickable-icon workspace-drawer-tab-menu" aria-label="More options" onclick={(e) => app.showMenu(e, more)}><Icon name="ellipsis" /></button>
  {/if}
  {#if onSettings}
    <button class="clickable-icon workspace-drawer-tab-settings" aria-label="Settings" onclick={onSettings}><Icon name="settings" /></button>
  {/if}
</div>
