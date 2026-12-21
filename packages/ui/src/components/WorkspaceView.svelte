<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import type { Leaf, View } from "../workspace.svelte";
  import { MarkdownView } from "../views/markdown-view";
  import ConfirmModal from "./ConfirmModal.svelte";
  import FileExplorer from "./FileExplorer.svelte";
  import Icon from "./Icon.svelte";
  import Menu from "./Menu.svelte";
  import Notices from "./Notices.svelte";
  import SettingsModal from "./SettingsModal.svelte";

  let { app, onSwitchVault }: { app: TesseraApp; onSwitchVault: () => void } = $props();
  const ws = app.workspace;
  const mobile = app.platform.isMobile;
  if (mobile) ws.leftOpen = false;

  function mount(node: HTMLElement, view: View) {
    let current = view.containerEl;
    node.append(current);
    return {
      update(v: View) {
        if (v.containerEl !== current) {
          current.remove();
          current = v.containerEl;
          node.append(current);
        }
      },
    };
  }

  const counts = $derived.by(() => {
    void ws.version;
    void tick;
    const v = ws.activeMarkdownView;
    if (!v) return null;
    const text = v.getEditorValue();
    const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu)?.length ?? 0;
    return { words, chars: text.length };
  });
  // Refresh the counts while typing, cheaply.
  let tick = $state(0);
  $effect(() => {
    const id = setInterval(() => tick++, 1500);
    return () => clearInterval(id);
  });

  function onKey(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === "n" && !e.shiftKey) {
      e.preventDefault();
      void app.createNewNote();
    } else if (key === "w") {
      e.preventDefault();
      const leaf = ws.activeLeaf;
      if (leaf) void ws.closeLeaf(leaf);
    } else if (key === "t") {
      e.preventDefault();
      ws.newTab();
    } else if (key === "e") {
      e.preventDefault();
      ws.activeMarkdownView?.toggleMode();
    } else if (key === ",") {
      e.preventDefault();
      app.settingsOpen = true;
    } else if (key === "tab") {
      e.preventDefault();
      const i = ws.leaves.findIndex((l) => l.id === ws.activeId);
      const n = ws.leaves.length;
      const next = ws.leaves[(i + (e.shiftKey ? n - 1 : 1)) % n];
      if (next) ws.setActive(next);
    }
  }

  function tabMenu(e: MouseEvent, leaf: Leaf) {
    app.showMenu(e, [
      { title: "Close", icon: "x", action: () => void ws.closeLeaf(leaf) },
      { title: "Close others", icon: "x-circle", action: () => { for (const l of [...ws.leaves]) if (l !== leaf && !l.pinned) void ws.closeLeaf(l); } },
      { title: leaf.pinned ? "Unpin" : "Pin", icon: "pin", action: () => (leaf.pinned = !leaf.pinned) },
    ]);
  }

  const mdView = $derived.by(() => {
    void ws.version;
    return ws.activeMarkdownView;
  });
</script>

<svelte:window onkeydown={onKey} />

<div class="app-container">
  <div class="horizontal-main-container">
    <div class="workspace" class:is-left-sidedock-open={ws.leftOpen}>
      {#if !mobile}
        <div class="workspace-ribbon side-dock-ribbon mod-left">
          <div class="side-dock-actions">
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Toggle file explorer" onclick={() => (ws.leftOpen = !ws.leftOpen)}><Icon name="panel-left" /></button>
            <button class="clickable-icon side-dock-ribbon-action" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="square-pen" /></button>
          </div>
          <div class="side-dock-settings">
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Open another vault" onclick={onSwitchVault}><Icon name="vault" /></button>
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Settings" onclick={() => (app.settingsOpen = true)}><Icon name="settings" /></button>
          </div>
        </div>
      {/if}

      {#if ws.leftOpen}
        {#if mobile}
          <div class="mobile-drawer-backdrop" role="presentation" onclick={() => (ws.leftOpen = false)}></div>
        {/if}
        <div class="workspace-split mod-horizontal mod-sidedock mod-left-split" class:is-mobile-drawer={mobile}>
          {#if mobile}
            <div class="mobile-drawer-header">
              <div class="mobile-drawer-vault">{app.name}</div>
              <button class="clickable-icon" aria-label="Settings" onclick={() => (app.settingsOpen = true)}><Icon name="settings" /></button>
              <button class="clickable-icon" aria-label="Open another vault" onclick={onSwitchVault}><Icon name="vault" /></button>
            </div>
          {/if}
          <div class="workspace-tabs mod-top">
            <div class="workspace-tab-container">
              <div class="workspace-leaf">
                <FileExplorer {app} onOpen={mobile ? () => (ws.leftOpen = false) : undefined} />
              </div>
            </div>
          </div>
          {#if !mobile}
            <div class="vault-profile">
              <div class="workspace-drawer-vault-name">{app.name}</div>
            </div>
          {/if}
        </div>
      {/if}

      <div class="workspace-split mod-vertical mod-root">
        <div class="workspace-tabs mod-top mod-top-left-space mod-active">
          {#if mobile}
            <div class="view-header mobile-top-bar">
              <button class="clickable-icon" aria-label="Open sidebar" onclick={() => (ws.leftOpen = true)}><Icon name="menu" /></button>
              <div class="view-header-title">{ws.activeLeaf?.title ?? ""}</div>
              {#if mdView}
                <button class="clickable-icon" aria-label="Toggle reading view" onclick={() => mdView?.toggleMode()}><Icon name={mdView.mode === "preview" ? "pencil" : "book-open"} /></button>
              {/if}
              <button class="clickable-icon" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="square-pen" /></button>
            </div>
          {:else}
            <div class="workspace-tab-header-container">
              <div class="workspace-tab-header-container-inner" role="tablist">
                {#each ws.leaves as leaf (leaf.id)}
                  <div
                    class="workspace-tab-header tappable"
                    class:is-active={leaf.id === ws.activeId}
                    class:mod-active={leaf.id === ws.activeId}
                    role="tab"
                    tabindex="0"
                    aria-selected={leaf.id === ws.activeId}
                    aria-label={leaf.title}
                    onclick={() => ws.setActive(leaf)}
                    onauxclick={(e) => e.button === 1 && void ws.closeLeaf(leaf)}
                    onkeydown={(e) => e.key === "Enter" && ws.setActive(leaf)}
                    oncontextmenu={(e) => tabMenu(e, leaf)}
                  >
                    <div class="workspace-tab-header-inner">
                      <div class="workspace-tab-header-inner-title">{leaf.title}</div>
                      {#if leaf.pinned}
                        <div class="workspace-tab-header-status-container"><Icon name="pin" size={14} /></div>
                      {:else}
                        <button class="workspace-tab-header-inner-close-button clickable-icon" aria-label="Close" onclick={(e) => { e.stopPropagation(); void ws.closeLeaf(leaf); }}><Icon name="x" size={14} /></button>
                      {/if}
                    </div>
                  </div>
                {/each}
                <button class="workspace-tab-header-new-tab clickable-icon" aria-label="New tab" onclick={() => ws.newTab()}><Icon name="plus" /></button>
              </div>
            </div>
          {/if}
          <div class="workspace-tab-container">
            {#each ws.leaves as leaf (leaf.id)}
              <div class="workspace-leaf" class:mod-active={leaf.id === ws.activeId} style:display={leaf.id === ws.activeId ? "" : "none"} use:mount={leaf.view}></div>
            {/each}
          </div>
        </div>
      </div>
    </div>
  </div>
  {#if !mobile}
    <div class="status-bar">
      {#if mdView}
        <div class="status-bar-item mod-clickable" role="button" tabindex="0" aria-label="Toggle Live Preview"
          onclick={() => void app.setAppSetting({ livePreview: !app.config.app().livePreview })}
          onkeydown={() => {}}>{mdView.mode === "preview" ? "Reading" : mdView.isLivePreview ? "Live Preview" : "Source mode"}</div>
      {/if}
      {#if counts}
        <div class="status-bar-item plugin-word-count">
          <span class="status-bar-item-segment">{counts.words} {counts.words === 1 ? "word" : "words"}</span>
          <span class="status-bar-item-segment">{counts.chars} {counts.chars === 1 ? "character" : "characters"}</span>
        </div>
      {/if}
    </div>
  {/if}
</div>

<Menu {app} />
<ConfirmModal {app} />
<SettingsModal {app} />
<Notices {app} />
