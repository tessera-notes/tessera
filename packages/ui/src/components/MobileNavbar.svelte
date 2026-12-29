<script lang="ts">
  // Obsidian's floating bottom bar on phones: back, forward, quick switcher,
  // new tab, tabs and the menu.
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app, onSwitchVault }: { app: TesseraApp; onSwitchVault: () => void } = $props();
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
