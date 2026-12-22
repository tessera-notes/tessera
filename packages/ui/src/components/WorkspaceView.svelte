<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { installHoverPreview } from "../hover-preview";
  import type { Leaf, View } from "../workspace.svelte";
  import { MarkdownView } from "../views/markdown-view";
  import BookmarksPane from "./BookmarksPane.svelte";
  import CommandPalette from "./CommandPalette.svelte";
  import ConfirmModal from "./ConfirmModal.svelte";
  import FileRecoveryModal from "./FileRecoveryModal.svelte";
  import GenericSuggest from "./GenericSuggest.svelte";
  import QuickSwitcher from "./QuickSwitcher.svelte";
  import RightSidebar from "./RightSidebar.svelte";
  import SearchPane from "./SearchPane.svelte";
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

  $effect(() => installHoverPreview(app, document.body));

  // Hotkeys run before the editor sees the key, so user bindings from hotkeys.json win.
  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (app.prompt || app.suggest || app.settingsOpen || app.confirmRequest || app.recoveryOpen !== false) return;
      if (e.isComposing || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
      if (app.commands.handleKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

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


<div class="app-container">
  <div class="horizontal-main-container">
    <div class="workspace" class:is-left-sidedock-open={ws.leftOpen}>
      {#if !mobile}
        <div class="workspace-ribbon side-dock-ribbon mod-left">
          <div class="side-dock-actions">
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Toggle file explorer" onclick={() => (ws.leftOpen = !ws.leftOpen)}><Icon name="panel-left" /></button>
            <button class="clickable-icon side-dock-ribbon-action" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="square-pen" /></button>
            {#if app.corePluginEnabled("daily-notes")}
              <button class="clickable-icon side-dock-ribbon-action" aria-label="Open today's daily note" onclick={() => app.commands.execute("daily-notes")}><Icon name="calendar-days" /></button>
            {/if}
            {#if app.corePluginEnabled("random-note")}
              <button class="clickable-icon side-dock-ribbon-action" aria-label="Open random note" onclick={() => app.commands.execute("random-note")}><Icon name="dices" /></button>
            {/if}
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Quick switcher" onclick={() => (app.prompt = "switcher")}><Icon name="file-search" /></button>
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Command palette" onclick={() => (app.prompt = "palette")}><Icon name="terminal" /></button>
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Toggle right sidebar" onclick={() => (ws.rightOpen = !ws.rightOpen)}><Icon name="panel-right" /></button>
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
            <div class="workspace-tab-header-container sidebar-tab-header">
              <button class="clickable-icon workspace-tab-header" class:is-active={ws.leftTab === "files"} aria-label="Files" onclick={() => (ws.leftTab = "files")}><Icon name="folder-closed" /></button>
              <button class="clickable-icon workspace-tab-header" class:is-active={ws.leftTab === "search"} aria-label="Search" onclick={() => (ws.leftTab = "search")}><Icon name="search" /></button>
              {#if app.corePluginEnabled("bookmarks")}
                <button class="clickable-icon workspace-tab-header" class:is-active={ws.leftTab === "bookmarks"} aria-label="Bookmarks" onclick={() => (ws.leftTab = "bookmarks")}><Icon name="bookmark" /></button>
              {/if}
            </div>
            <div class="workspace-tab-container">
              <div class="workspace-leaf">
                {#if ws.leftTab === "files"}
                  <FileExplorer {app} onOpen={mobile ? () => (ws.leftOpen = false) : undefined} />
                {:else if ws.leftTab === "bookmarks"}
                  <BookmarksPane {app} />
                {:else}
                  <SearchPane {app} bind:query={app.searchQuery} />
                {/if}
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
              <button class="clickable-icon" aria-label="Links and outline" onclick={() => (ws.rightOpen = !ws.rightOpen)}><Icon name="panel-right" /></button>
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
      {#if ws.rightOpen}
        {#if mobile}<div class="mobile-drawer-backdrop" role="presentation" onclick={() => (ws.rightOpen = false)}></div>{/if}
        <RightSidebar {app} onSearch={(q) => { app.openSearch(q); if (mobile) ws.rightOpen = false; }} />
      {/if}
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

{#if app.prompt === "palette"}<CommandPalette {app} />{:else if app.prompt === "switcher"}<QuickSwitcher {app} />{/if}
{#if app.suggest}<GenericSuggest {app} req={app.suggest} />{/if}
{#if app.recoveryOpen !== false}<FileRecoveryModal {app} initialPath={app.recoveryOpen} onClose={() => (app.recoveryOpen = false)} />{/if}
<Menu {app} />
<ConfirmModal {app} />
<SettingsModal {app} />
<Notices {app} />
