<script lang="ts">
  // Obsidian's floating bottom bar on phones: back, forward, quick switcher,
  // new tab, tabs and the menu. With the native interface (Obsidian's Android
  // default): a pill with the tabs and quick switcher, and a New note button.
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app, onSwitchVault, native = false }: { app: TesseraApp; onSwitchVault: () => void; native?: boolean } = $props();
  const ws = app.workspace;
  const canBack = $derived((void ws.version, ws.canGo(-1)));
  const canForward = $derived((void ws.version, ws.canGo(1)));
  const tabs = $derived((void ws.version, ws.leaves.length));

  function menu(e: MouseEvent) {
    app.showMenu(e, [
      { title: "Command palette", icon: "terminal", action: () => (app.prompt = "palette") },
      { title: "Links and outline", icon: "panel-right", action: () => (ws.rightOpen = true) },
      "separator",
      { title: "Settings", icon: "settings", action: () => (app.settingsOpen = true) },
      { title: "Open another vault", icon: "vault", action: onSwitchVault },
    ]);
  }
</script>

{#if native}
<div class="mobile-navbar mod-native">
  <div class="mobile-navbar-pill">
    <button class="clickable-icon" aria-label="Show tab overview" onclick={() => (app.tabSwitcherOpen = true)}><span class="mobile-navbar-tabs-number">{tabs}</span></button>
    <button class="clickable-icon" aria-label="Open quick switcher" onclick={() => (app.prompt = "switcher")}><Icon name="search" size={24} /></button>
  </div>
  <button class="mobile-navbar-fab" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="plus" size={24} /></button>
</div>
{:else}
<div class="mobile-navbar mod-raised">
  <div class="mobile-navbar-actions">
    <div class="mobile-navbar-action mobile-navbar-action-back">
      <button class="clickable-icon" class:is-disabled={!canBack} aria-label="Navigate back" aria-disabled={!canBack} onclick={() => void ws.go(-1)}><Icon name="chevron-left" size={20} /></button>
    </div>
    <div class="mobile-navbar-action mobile-navbar-action-forward">
      <button class="clickable-icon" class:is-disabled={!canForward} aria-label="Navigate forward" aria-disabled={!canForward} onclick={() => void ws.go(1)}><Icon name="chevron-right" size={20} /></button>
    </div>
    <div class="mobile-navbar-action mobile-navbar-action-quick-switcher">
      <button class="clickable-icon" aria-label="Open quick switcher" onclick={() => (app.prompt = "switcher")}><Icon name="search" size={20} /></button>
    </div>
    <div class="mobile-navbar-action mobile-navbar-action-new-tab">
      <button class="clickable-icon" aria-label="New tab" onclick={() => ws.newTab(ws.activeGroup)}><Icon name="plus" size={20} /></button>
    </div>
    <div class="mobile-navbar-action mobile-navbar-action-tabs">
      <button class="clickable-icon" aria-label="Show tabs" onclick={() => (app.tabSwitcherOpen = true)}><span class="mobile-navbar-tabs-number">{tabs}</span></button>
    </div>
    <div class="mobile-navbar-action mobile-navbar-action-menu">
      <button class="clickable-icon" aria-label="Menu" onclick={menu}><Icon name="menu" size={20} /></button>
    </div>
  </div>
</div>
{/if}
