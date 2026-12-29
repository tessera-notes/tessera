<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { installHoverPreview } from "../hover-preview";
  import { MarkdownView } from "../views/markdown-view";
  import BookmarksPane from "./BookmarksPane.svelte";
  import CommandPalette from "./CommandPalette.svelte";
  import ConfirmModal from "./ConfirmModal.svelte";
  import DeletedFilesModal from "./DeletedFilesModal.svelte";
  import FileRecoveryModal from "./FileRecoveryModal.svelte";
  import VersionHistoryModal from "./VersionHistoryModal.svelte";
  import GenericSuggest from "./GenericSuggest.svelte";
  import QuickSwitcher from "./QuickSwitcher.svelte";
  import RightSidebar from "./RightSidebar.svelte";
  import SearchPane from "./SearchPane.svelte";
  import SplitView from "./SplitView.svelte";
  import TabGroupView from "./TabGroupView.svelte";
  import FileExplorer from "./FileExplorer.svelte";
  import Icon from "./Icon.svelte";
  import Menu from "./Menu.svelte";
  import MobileToolbar from "./MobileToolbar.svelte";
  import MobileNavbar from "./MobileNavbar.svelte";
  import DrawerTabBar from "./DrawerTabBar.svelte";
  import { nativeUi } from "../native-ui.svelte";
  import { TFile, TFolder } from "@tessera-notes/core";
  import { drawerSwipe, inSideScroller } from "../gestures";
  import MobileTabSwitcher from "./MobileTabSwitcher.svelte";
  import { phoneLayout } from "../screen.svelte";
  import Notices from "./Notices.svelte";
  import SettingsModal from "./SettingsModal.svelte";
  import SyncPanel from "./SyncPanel.svelte";
  import SyncStatus from "./SyncStatus.svelte";

  let { app, onSwitchVault }: { app: TesseraApp; onSwitchVault: () => void } = $props();
  const ws = app.workspace;
  const mobile = app.platform.isMobile;
  /** Obsidian's phone layout (tablets keep the older mobile layout). */
  const phone = $derived(phoneLayout(mobile));
  /** Obsidian's Android "Native interface" (on by default). */
  const native = $derived(phone && nativeUi.on);

  const LEFT_TABS = $derived([
    { id: "files", label: "Files", icon: "folder-closed" },
    { id: "search", label: "Search", icon: "search" },
    ...(app.corePluginEnabled("bookmarks") ? [{ id: "bookmarks", label: "Bookmarks", icon: "bookmark" }] : []),
  ]);
  /** "5 files, 2 folders" under the vault name in the phone drawer. */
  const vaultInfo = $derived.by(() => {
    void app.treeVersion;
    let files = 0;
    let folders = 0;
    for (const f of app.vault.getAllLoadedFiles()) {
      if (f instanceof TFile) files++;
      else if (f instanceof TFolder && f.path !== "/" && f.path !== "") folders++;
    }
    return `${files} ${files === 1 ? "file" : "files"}, ${folders} ${folders === 1 ? "folder" : "folders"}`;
  });

  // Swiping sideways on the note opens a drawer on phones, as in Obsidian.
  // Touch events keep arriving after the page starts scrolling (pointer
  // events are cancelled then); the mouse stands in for touch in the desktop
  // phone mode.
  $effect(() => {
    if (!phone) return;
    let start: { x: number; y: number; scrollable: boolean } | null = null;
    const overlayOpen = () =>
      !!(app.prompt || app.settingsOpen || app.menu || app.tabSwitcherOpen || app.confirmRequest || app.suggest ||
        app.historyFile || app.recoveryOpen !== false || app.deletedOpen);
    const begin = (x: number, y: number, target: EventTarget | null) => {
      const el = target instanceof Element ? target : null;
      const selecting = !!window.getSelection()?.toString();
      start = ws.leftOpen || ws.rightOpen || overlayOpen() || selecting || !el?.closest(".mod-root")
        ? null
        : { x, y, scrollable: inSideScroller(el) };
    };
    const track = (x: number, y: number) => {
      if (!start) return;
      const side = drawerSwipe(start, { x, y });
      if (side === "left") ws.leftOpen = true;
      else if (side === "right") ws.rightOpen = true;
      if (side) start = null;
    };
    const end = () => (start = null);
    const touchStart = (e: TouchEvent) => e.touches.length === 1 ? begin(e.touches[0]!.clientX, e.touches[0]!.clientY, e.target) : end();
    const touchMove = (e: TouchEvent) => e.touches[0] && track(e.touches[0].clientX, e.touches[0].clientY);
    const mouseDown = (e: PointerEvent) => e.pointerType === "mouse" && begin(e.clientX, e.clientY, e.target);
    const mouseMove = (e: PointerEvent) => e.pointerType === "mouse" && track(e.clientX, e.clientY);
    const listen = [
      ["touchstart", touchStart], ["touchmove", touchMove], ["touchend", end], ["touchcancel", end],
      ["pointerdown", mouseDown], ["pointermove", mouseMove], ["pointerup", end],
    ] as const;
    for (const [name, fn] of listen) window.addEventListener(name, fn as EventListener, { capture: true, passive: true });
    return () => {
      for (const [name, fn] of listen) window.removeEventListener(name, fn as EventListener, { capture: true });
    };
  });

  // Android back closes an open drawer first.
  $effect(() => {
    if (!mobile || !(ws.leftOpen || ws.rightOpen)) return;
    return app.backStack.push(() => {
      ws.leftOpen = false;
      ws.rightOpen = false;
    });
  });
  if (mobile) ws.leftOpen = false;

  /** Backlinks to and properties of the active note, for the status bar (as Obsidian's). */
  const noteCounts = $derived.by(() => {
    void ws.version;
    void app.treeVersion;
    void tick;
    const file = ws.activeFile;
    if (!file || !ws.activeMarkdownView) return null;
    const links = app.metadataCache.resolvedLinks;
    let backlinks = 0;
    for (const src in links) if (src !== file.path && links[src]?.[file.path]) backlinks++;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    const properties = fm ? Object.keys(fm).filter((k) => k !== "position").length : 0;
    return { backlinks, properties };
  });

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

  // Save the layout whenever it changes.
  $effect(() => {
    void ws.version;
    void ws.leftOpen;
    void ws.leftTab;
    void ws.rightOpen;
    void ws.rightTab;
    app.scheduleLayoutSave();
  });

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

  const mdView = $derived.by(() => {
    void ws.version;
    return ws.activeMarkdownView;
  });

  /** The editor mode menu, as Obsidian's status bar offers it. */
  function editorModeMenu(e: MouseEvent | KeyboardEvent) {
    const v = mdView;
    if (!v) return;
    const at = e instanceof MouseEvent ? e : new MouseEvent("click", { clientX: (e.currentTarget as HTMLElement).getBoundingClientRect().left, clientY: (e.currentTarget as HTMLElement).getBoundingClientRect().top });
    const setEditing = (livePreview: boolean) => {
      if (v.mode === "preview") v.toggleMode();
      void app.setAppSetting({ livePreview });
    };
    app.showMenu(at, [
      { title: "Live Preview", icon: "pencil", action: () => setEditing(true) },
      { title: "Source mode", icon: "code", action: () => setEditing(false) },
      { title: "Reading", icon: "book-open", action: () => v.mode !== "preview" && v.toggleMode() },
    ]);
  }
</script>


<div class="app-container">
  <div class="horizontal-main-container">
    <div class="workspace" class:is-left-sidedock-open={ws.leftOpen} class:is-right-sidedock-open={ws.rightOpen}>
      {#if !mobile}
        <div class="workspace-ribbon side-dock-ribbon mod-left">
          <div class="sidebar-toggle-button mod-left" role="button" tabindex="0" aria-label="Toggle left sidebar"
            onclick={() => (ws.leftOpen = !ws.leftOpen)} onkeydown={(e) => (e.key === "Enter" || e.key === " ") && (ws.leftOpen = !ws.leftOpen)}>
            <div class="clickable-icon"><Icon name="panel-left" /></div>
          </div>
          <!-- Obsidian's ribbon order, for the features Tessera has. -->
          <div class="side-dock-actions">
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Open quick switcher" onclick={() => (app.prompt = "switcher")}><Icon name="file-search" /></button>
            {#if app.corePluginEnabled("daily-notes")}
              <button class="clickable-icon side-dock-ribbon-action" aria-label="Open today's daily note" onclick={() => app.commands.execute("daily-notes")}><Icon name="calendar-days" /></button>
            {/if}
            {#if app.corePluginEnabled("templates")}
              <button class="clickable-icon side-dock-ribbon-action" aria-label="Insert template" onclick={() => app.commands.execute("insert-template")}><Icon name="files" /></button>
            {/if}
            <button class="clickable-icon side-dock-ribbon-action" aria-label="Open command palette" onclick={() => (app.prompt = "palette")}><Icon name="terminal" /></button>
            {#if app.corePluginEnabled("random-note")}
              <button class="clickable-icon side-dock-ribbon-action" aria-label="Open random note" onclick={() => app.commands.execute("random-note")}><Icon name="dices" /></button>
            {/if}
          </div>
          <div class="side-dock-settings"></div>
        </div>
      {/if}

      {#if ws.leftOpen}
        {#if mobile}
          <div class="mobile-drawer-backdrop" role="presentation" onclick={() => (ws.leftOpen = false)}></div>
        {/if}
        <div class="workspace-split mod-horizontal mod-sidedock mod-left-split" class:is-mobile-drawer={mobile} class:workspace-drawer={phone} class:mod-left={phone}>
          {#if mobile && !phone}
            <div class="mobile-drawer-header">
              <div class="mobile-drawer-vault">{app.name}</div>
              <SyncStatus {app} />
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
              <div class="workspace-leaf" data-type={ws.leftTab}>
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
          {#if native}
            <!-- Native interface: the vault name at the top, as Obsidian's Android drawer. -->
            <div class="workspace-drawer-vault-header">
              <div class="workspace-drawer-vault-name" role="button" tabindex="0" aria-label="Open another vault"
                onclick={onSwitchVault} onkeydown={(e) => e.key === "Enter" && onSwitchVault()}>
                <span class="workspace-drawer-vault-name-text">{app.name}</span>
                <span class="workspace-drawer-vault-name-chevron"><Icon name="chevrons-up-down" size={20} /></span>
              </div>
              <SyncStatus {app} />
            </div>
          {/if}
          {#if phone}
            <DrawerTabBar {app} tabs={LEFT_TABS} active={ws.leftTab} onSelect={(id) => (ws.leftTab = id as typeof ws.leftTab)}
              onSettings={native ? () => { ws.leftOpen = false; app.settingsOpen = true; } : undefined}
              more={[
                ...(native ? [{ title: "Command palette", icon: "terminal", action: () => { ws.leftOpen = false; app.prompt = "palette"; } }] : []),
                { title: "New note", icon: "square-pen", action: () => { ws.leftOpen = false; void app.createNewNote(); } },
                { title: "Reveal current file", icon: "crosshair", action: () => app.commands.execute("file-explorer:reveal-active-file") },
              ]} />
          {/if}
          {#if phone && !native}
            <!-- The vault name, its counts and settings at the foot of the drawer, as in Obsidian. -->
            <div class="workspace-drawer-header">
              <div class="workspace-drawer-header-left">
                <div class="workspace-drawer-header-name">
                  <div class="workspace-drawer-header-switcher" role="button" tabindex="0" aria-label="Open another vault"
                    onclick={onSwitchVault} onkeydown={(e) => e.key === "Enter" && onSwitchVault()}>
                    <span class="workspace-drawer-header-name-text">{app.name}</span>
                    <span class="workspace-drawer-header-name-chevron"><Icon name="chevron-down" size={16} /></span>
                  </div>
                </div>
                <div class="workspace-drawer-header-info">{vaultInfo}</div>
              </div>
              <SyncStatus {app} />
              <button class="clickable-icon workspace-drawer-header-icon mod-raised" aria-label="Settings" onclick={() => { ws.leftOpen = false; app.settingsOpen = true; }}><Icon name="settings" /></button>
            </div>
          {/if}
          {#if !mobile}
            <!-- The vault switcher and settings at the foot of the sidebar, as in Obsidian. -->
            <div class="workspace-sidedock-vault-profile">
              <div class="workspace-drawer-vault-switcher" role="button" tabindex="0" aria-label="Open another vault"
                onclick={onSwitchVault} onkeydown={(e) => (e.key === "Enter" || e.key === " ") && onSwitchVault()}>
                <div class="workspace-drawer-vault-switcher-icon"><Icon name="chevrons-up-down" /></div>
                <div class="workspace-drawer-vault-name">{app.name}</div>
              </div>
              <div class="workspace-drawer-vault-actions">
                <button class="clickable-icon" aria-label="Settings" onclick={() => (app.settingsOpen = true)}><Icon name="settings" /></button>
              </div>
            </div>
          {/if}
        </div>
      {/if}

      <div class="workspace-split mod-vertical mod-root">
        {#if mobile}
          <div class="workspace-tabs mod-top mod-active mobile-main">
            {#if !phone}
            <div class="view-header mobile-top-bar">
              <button class="clickable-icon" aria-label="Open sidebar" onclick={() => (ws.leftOpen = true)}><Icon name="menu" /></button>
              <div class="view-header-title">{ws.activeLeaf?.title ?? ""}</div>
              {#if mdView}
                <button class="clickable-icon" aria-label="Toggle reading view" onclick={() => mdView?.toggleMode()}><Icon name={mdView.mode === "preview" ? "pencil" : "book-open"} /></button>
              {/if}
              <button class="clickable-icon" aria-label="Links and outline" onclick={() => (ws.rightOpen = !ws.rightOpen)}><Icon name="panel-right" /></button>
              <button class="clickable-icon" aria-label="New note" onclick={() => void app.createNewNote()}><Icon name="square-pen" /></button>
            </div>
            {/if}
            <TabGroupView {app} group={ws.activeGroup} mobile />
            <MobileToolbar {app} />
            {#if phone}<MobileNavbar {app} {onSwitchVault} {native} />{/if}
          </div>
        {:else}
          <SplitView {app} node={ws.root} />
        {/if}
      </div>
      {#if ws.rightOpen}
        {#if mobile}<div class="mobile-drawer-backdrop" role="presentation" onclick={() => (ws.rightOpen = false)}></div>{/if}
        <RightSidebar {app} {phone} onSearch={(q) => { app.openSearch(q); if (mobile) ws.rightOpen = false; }} />
      {/if}
    </div>
  </div>
  {#if !mobile}
    <div class="status-bar">
      {#if noteCounts}
        <div class="status-bar-item plugin-backlink mod-clickable" role="button" tabindex="0"
          onclick={() => { ws.rightOpen = true; ws.rightTab = "backlinks"; }} onkeydown={(e) => e.key === "Enter" && ((ws.rightOpen = true), (ws.rightTab = "backlinks"))}>
          {noteCounts.backlinks} {noteCounts.backlinks === 1 ? "backlink" : "backlinks"}
        </div>
        {#if noteCounts.properties}
          <div class="status-bar-item plugin-properties mod-clickable" role="button" tabindex="0"
            onclick={() => { ws.rightOpen = true; ws.rightTab = "properties"; }} onkeydown={(e) => e.key === "Enter" && ((ws.rightOpen = true), (ws.rightTab = "properties"))}>
            {noteCounts.properties} {noteCounts.properties === 1 ? "property" : "properties"}
          </div>
        {/if}
      {/if}
      {#if mdView}
        {@const mode = mdView.mode === "preview" ? "Reading" : mdView.isLivePreview ? "Live Preview" : "Source mode"}
        <div class="status-bar-item plugin-editor-status mod-clickable" role="button" tabindex="0" aria-label={mode}
          onclick={editorModeMenu} onkeydown={(e) => (e.key === "Enter" || e.key === " ") && editorModeMenu(e)}>
          <span class="status-bar-item-icon"><Icon name={mdView.mode === "preview" ? "book-open" : mdView.isLivePreview ? "pencil" : "code"} size={16} /></span>
        </div>
      {/if}
      {#if counts}
        <div class="status-bar-item plugin-word-count">
          <span class="status-bar-item-segment">{counts.words} {counts.words === 1 ? "word" : "words"}</span>
          <span class="status-bar-item-segment">{counts.chars} {counts.chars === 1 ? "character" : "characters"}</span>
        </div>
      {/if}
      <SyncStatus {app} />
    </div>
  {/if}
</div>

{#if app.prompt === "palette"}<CommandPalette {app} />{:else if app.prompt === "switcher"}<QuickSwitcher {app} />{/if}
{#if app.suggest}<GenericSuggest {app} req={app.suggest} />{/if}
{#if app.recoveryOpen !== false}<FileRecoveryModal {app} initialPath={app.recoveryOpen} onClose={() => (app.recoveryOpen = false)} />{/if}
{#if app.historyFile}<VersionHistoryModal {app} file={app.historyFile} onClose={() => (app.historyFile = null)} />{/if}
{#if app.deletedOpen}<DeletedFilesModal {app} onClose={() => (app.deletedOpen = false)} />{/if}
{#if app.tabSwitcherOpen}<MobileTabSwitcher {app} />{/if}
<Menu {app} />
<SettingsModal {app} />
<!-- After the settings, so that a confirmation asked from there shows on top. -->
<ConfirmModal {app} />
<SyncPanel {app} />
<Notices {app} />
