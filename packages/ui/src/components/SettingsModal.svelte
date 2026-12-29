<script lang="ts">
  import { phoneLayout } from "../screen.svelte";
  import { nativeUi, setNativeUi } from "../native-ui.svelte";
  import { checkNow, setAutoUpdate, updates } from "../update-checker.svelte";
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";
  import SyncSettings from "./SyncSettings.svelte";

  let { app }: { app: TesseraApp } = $props();
  let tab = $state<string>("editor");
  /** Phones show the list of sections first, then one section as its own page (as Obsidian). */
  const phone = $derived(phoneLayout(app.platform.isMobile));
  let phonePage = $state(false);
  const open = (id: string) => {
    tab = id;
    phonePage = true;
  };
  // Android back: settings itself, below its section page.
  $effect(() => {
    if (!app.settingsOpen || !app.platform.isMobile) return;
    return app.backStack.push(close);
  });
  // Android back: from a page to the list, then closes settings.
  $effect(() => {
    if (!app.settingsOpen || !phone || !phonePage) return;
    return app.backStack.push(() => (phonePage = false));
  });

  const CORE_PLUGINS: [string, string, string][] = [
    ["backlink", "Backlinks", "Show links to the current note in the sidebar."],
    ["bookmarks", "Bookmarks", "Bookmark notes, folders, headings and searches."],
    ["daily-notes", "Daily notes", "Open a note for today."],
    ["file-recovery", "File recovery", "Keep snapshots of notes to undo mistakes."],
    ["footnotes", "Footnotes view", "List the footnotes of the current note."],
    ["note-composer", "Note composer", "Merge notes and extract text into new notes."],
    ["outgoing-link", "Outgoing links", "Show links from the current note."],
    ["outline", "Outline", "Show the headings of the current note."],
    ["page-preview", "Page preview", "Preview notes by hovering links."],
    ["properties", "Properties view", "Edit note properties in the sidebar."],
    ["random-note", "Random note", "Open a random note."],
    ["slash-command", "Slash commands", "Type / in the editor to run a command."],
    ["tag-pane", "Tags view", "Show all tags in the vault."],
    ["templates", "Templates", "Insert templates into notes."],
    ["zk-prefixer", "Unique note creator", "Create notes named with a timestamp."],
  ];

  let frameStyle = $state(app.platform.savedFrameStyle ?? app.platform.frameStyle ?? "hidden");
  async function changeFrame(style: "hidden" | "native") {
    frameStyle = style;
    await app.platform.setFrameStyle?.(style);
    if (style !== app.platform.frameStyle) app.notice("Restart Tessera to change the window frame.");
  }
  const MAIN_TABS: [string, string][] = [
    ["editor", "Editor"], ["files", "Files and links"], ["appearance", "Appearance"],
    // Phones only: Obsidian's Android "Interface" section.
    ...(phoneLayout(app.platform.isMobile) ? [["interface", "Interface"] as [string, string]] : []),
    ["core", "Core plugins"], ["sync", "Sync"], ["about", "About"],
  ];
  /** Sidebar icons, as Obsidian's settings sidebar has them. */
  const TAB_ICONS: Record<string, string> = {
    editor: "pencil", files: "folder-cog", appearance: "palette", interface: "smartphone", core: "plug", sync: "refresh-cw", about: "info",
    "daily-notes": "calendar-days", templates: "files", "zk-prefixer": "file-plus", "file-recovery": "history",
  };
  const PLUGIN_TABS: [string, string][] = [["daily-notes", "Daily notes"], ["templates", "Templates"], ["zk-prefixer", "Unique note creator"], ["file-recovery", "File recovery"]];
  const pageTitle = $derived([...MAIN_TABS, ...PLUGIN_TABS].find(([id]) => id === tab)?.[1] ?? "Settings");

  let themeList = $state<string[]>([]);
  let snippetList = $state<string[]>([]);
  async function refreshLists() {
    themeList = await app.themes.listThemes();
    snippetList = await app.themes.listSnippets();
    await app.themes.apply();
  }
  $effect(() => {
    if (app.settingsOpen && tab === "appearance") void refreshLists();
  });
  $effect(() => {
    if (app.settingsOpen && app.settingsTab) {
      tab = app.settingsTab;
      phonePage = true;
      app.settingsTab = null;
    }
  });

  const plugin = (file: string) => {
    void app.settingsVersion;
    const raw = app.config.getRaw(file);
    return (Array.isArray(raw) ? {} : raw) as Record<string, unknown>;
  };

  const a = $derived.by(() => {
    void app.settingsVersion;
    return app.config.app();
  });
  const ap = $derived.by(() => {
    void app.settingsVersion;
    return app.config.appearance();
  });

  type Toggle = { key: keyof ReturnType<TesseraApp["config"]["app"]>; name: string; desc: string };
  const editorToggles: Toggle[] = [
    { key: "livePreview", name: "Live Preview", desc: "Show formatting while editing. Turn off for plain Markdown source." },
    { key: "readableLineLength", name: "Readable line length", desc: "Limit the maximum line length." },
    { key: "strictLineBreaks", name: "Strict line breaks", desc: "Ignore single line breaks in reading view, as Markdown does." },
    { key: "showInlineTitle", name: "Show inline title", desc: "Show the file name as an editable title in the note." },
    { key: "spellcheck", name: "Spellcheck", desc: "Check spelling while you type." },
    { key: "showLineNumber", name: "Line numbers", desc: "Show line numbers in the editor gutter." },
    { key: "foldHeading", name: "Fold headings", desc: "Fold content under headings." },
    { key: "foldIndent", name: "Fold indent", desc: "Fold lists and indented content." },
    { key: "autoPairBrackets", name: "Auto-pair brackets", desc: "Close brackets automatically." },
    { key: "autoPairMarkdown", name: "Auto-pair Markdown syntax", desc: "Wrap the selection when typing *, _, =, ~ or `." },
    { key: "smartIndentList", name: "Smart lists", desc: "Continue and indent lists automatically." },
    { key: "useTab", name: "Indent using tabs", desc: "Use tabs instead of spaces." },
    { key: "vimMode", name: "Vim key bindings", desc: "Edit with Vim keys." },
  ];
  const fileToggles: Toggle[] = [
    { key: "alwaysUpdateLinks", name: "Automatically update internal links", desc: "Update links without asking when renaming or moving a file." },
    { key: "useMarkdownLinks", name: "Use Markdown links", desc: "Insert [text](link) style links instead of [[wikilinks]]." },
    { key: "promptDelete", name: "Confirm file deletion", desc: "Ask before deleting a file." },
    { key: "showUnsupportedFiles", name: "Detect all file extensions", desc: "Show files of every type in the file explorer." },
  ];

  function close() {
    app.settingsOpen = false;
    phonePage = false;
  }
</script>

<svelte:window onkeydown={(e) => app.settingsOpen && e.key === "Escape" && close()} />

{#if app.settingsOpen}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation" onclick={close}></div>
    <div class="modal mod-settings" class:mod-phone-page={phone && phonePage} role="dialog" aria-modal="true" aria-label="Settings">
      <button class="modal-close-button clickable-icon" aria-label="Close" onclick={close}><Icon name="x" /></button>
      {#if phone}
        <div class="settings-phone-header">
          {#if phonePage}<button class="clickable-icon settings-phone-back" aria-label="Back" onclick={() => (phonePage = false)}><Icon name={nativeUi.on ? "arrow-left" : "chevron-left"} /></button>
          {:else if nativeUi.on}<button class="clickable-icon settings-phone-back" aria-label="Back" onclick={close}><Icon name="arrow-left" /></button>{/if}
          <div class="settings-phone-title">{phonePage ? pageTitle : "Settings"}</div>
        </div>
      {/if}
      <div class="vertical-tab-header">
        <div class="vertical-tab-header-group">
          <div class="vertical-tab-header-group-title">Options</div>
          {#each MAIN_TABS as [id, title] (id)}
            <div class="vertical-tab-nav-item" class:is-active={tab === id} role="tab" tabindex="0" aria-selected={tab === id}
              onclick={() => open(id)} onkeydown={(e) => e.key === "Enter" && open(id)}><div class="vertical-tab-nav-item-icon"><Icon name={TAB_ICONS[id] ?? "settings"} /></div>{title}<div class="vertical-tab-nav-item-chevron"><Icon name="chevron-right" /></div></div>
          {/each}
        </div>
        <div class="vertical-tab-header-group">
          <div class="vertical-tab-header-group-title">Core plugins</div>
          {#each PLUGIN_TABS as [id, title] (id)}
            {#if app.corePluginEnabled(id)}
              <div class="vertical-tab-nav-item" class:is-active={tab === id} role="tab" tabindex="0" aria-selected={tab === id}
                onclick={() => open(id)} onkeydown={(e) => e.key === "Enter" && open(id)}><div class="vertical-tab-nav-item-icon"><Icon name={TAB_ICONS[id] ?? "settings"} /></div>{title}<div class="vertical-tab-nav-item-chevron"><Icon name="chevron-right" /></div></div>
            {/if}
          {/each}
        </div>
      </div>
      <div class="vertical-tab-content-container">
        <div class="vertical-tab-content">
          {#if tab === "editor"}
            <div class="setting-item">
              <div class="setting-item-info">
                <div class="setting-item-name">Default view for new tabs</div>
              </div>
              <div class="setting-item-control">
                <select class="dropdown" value={a.defaultViewMode} onchange={(e) => void app.setAppSetting({ defaultViewMode: e.currentTarget.value })}>
                  <option value="source">Editing view</option>
                  <option value="preview">Reading view</option>
                </select>
              </div>
            </div>
            {#each editorToggles as t (t.key)}
              {@render toggle(t)}
            {/each}
          {:else if tab === "files"}
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Default location for new notes</div></div>
              <div class="setting-item-control">
                <select class="dropdown" value={a.newFileLocation} onchange={(e) => void app.setAppSetting({ newFileLocation: e.currentTarget.value })}>
                  <option value="root">Vault folder</option>
                  <option value="current">Same folder as current file</option>
                  <option value="folder">In the folder specified below</option>
                </select>
              </div>
            </div>
            {#if a.newFileLocation === "folder"}
              {@render text("newFileFolderPath", "Folder to create new notes in", "")}
            {/if}
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">New link format</div></div>
              <div class="setting-item-control">
                <select class="dropdown" value={a.newLinkFormat} onchange={(e) => void app.setAppSetting({ newLinkFormat: e.currentTarget.value })}>
                  <option value="shortest">Shortest path when possible</option>
                  <option value="relative">Relative path to file</option>
                  <option value="absolute">Absolute path in vault</option>
                </select>
              </div>
            </div>
            {@render text("attachmentFolderPath", "Default location for new attachments", "\"/\" is the vault root, \"./\" the note's folder, \"./sub\" a subfolder of it.")}
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Deleted files</div></div>
              <div class="setting-item-control">
                <select class="dropdown" value={a.trashOption} onchange={(e) => void app.setAppSetting({ trashOption: e.currentTarget.value })}>
                  <option value="system">Move to system trash</option>
                  <option value="local">Move to vault trash (.trash folder)</option>
                  <option value="none">Permanently delete</option>
                </select>
              </div>
            </div>
            {#each fileToggles as t (t.key)}
              {@render toggle(t)}
            {/each}
          {:else if tab === "appearance"}
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Base color scheme</div></div>
              <div class="setting-item-control">
                <select class="dropdown" value={ap.theme} onchange={(e) => void app.setAppearanceSetting({ theme: e.currentTarget.value })}>
                  <option value="system">Adapt to system</option>
                  <option value="moonstone">Light</option>
                  <option value="obsidian">Dark</option>
                </select>
              </div>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Font size</div><div class="setting-item-description">{ap.baseFontSize}px</div></div>
              <div class="setting-item-control">
                <input type="range" min="10" max="30" value={ap.baseFontSize} class="slider"
                  onchange={(e) => void app.setAppearanceSetting({ baseFontSize: Number(e.currentTarget.value) })} />
              </div>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Accent color</div></div>
              <div class="setting-item-control">
                <input type="color" value={ap.accentColor || "#3aa99f"} onchange={(e) => void app.setAppearanceSetting({ accentColor: e.currentTarget.value })} />
                {#if ap.accentColor}<button onclick={() => void app.setAppearanceSetting({ accentColor: "" })}>Reset</button>{/if}
              </div>
            </div>
            {#if app.platform.setFrameStyle && app.platform.windowControls}
              <div class="setting-item">
                <div class="setting-item-info"><div class="setting-item-name">Window frame style</div>
                  <div class="setting-item-description">Hidden draws the window buttons in the tab row. Takes effect after a restart.</div></div>
                <div class="setting-item-control">
                  <select class="dropdown" value={frameStyle} onchange={(e) => void changeFrame(e.currentTarget.value as "hidden" | "native")}>
                    <option value="hidden">Hidden (default)</option>
                    <option value="native">Native frame</option>
                  </select>
                </div>
              </div>
            {/if}
            <div class="setting-item setting-item-heading"><div class="setting-item-name">Themes</div></div>
            <div class="setting-item">
              <div class="setting-item-info"><div class="setting-item-name">Theme</div><div class="setting-item-description">Themes installed in {app.vault.configDir}/themes. Obsidian community themes work here.</div></div>
              <div class="setting-item-control">
                <select class="dropdown" value={ap.cssTheme} onchange={(e) => void app.setAppearanceSetting({ cssTheme: e.currentTarget.value })}>
                  <option value="">Default</option>
                  {#each themeList as t (t)}<option value={t}>{t}</option>{/each}
                </select>
              </div>
            </div>
            <div class="setting-item setting-item-heading">
              <div class="setting-item-info"><div class="setting-item-name">CSS snippets</div><div class="setting-item-description">.css files in {app.vault.configDir}/snippets.</div></div>
              <div class="setting-item-control">
                <button class="clickable-icon" aria-label="Reload snippets" onclick={refreshLists}><Icon name="refresh-cw" /></button>
                {#if app.platform.showInFolder}<button class="clickable-icon" aria-label="Open snippets folder" onclick={() => app.platform.showInFolder!(app.vaultPath, `${app.vault.configDir}/snippets/`)}><Icon name="folder-open" /></button>{/if}
              </div>
            </div>
            {#each snippetList as sn (sn)}
              {@const on = ap.enabledCssSnippets.includes(sn)}
              <div class="setting-item mod-toggle">
                <div class="setting-item-info"><div class="setting-item-name">{sn}</div></div>
                <div class="setting-item-control">
                  <div class="checkbox-container" class:is-enabled={on} role="switch" aria-checked={on} aria-label={sn} tabindex="0"
                    onclick={() => void app.setAppearanceSetting({ enabledCssSnippets: on ? ap.enabledCssSnippets.filter((x) => x !== sn) : [...ap.enabledCssSnippets, sn] })}
                    onkeydown={() => {}}>
                    <input type="checkbox" tabindex="-1" checked={on} />
                  </div>
                </div>
              </div>
            {:else}
              <div class="setting-item-description">No snippets found.</div>
            {/each}
          {:else if tab === "interface"}
            <div class="setting-item mod-toggle">
              <div class="setting-item-info"><div class="setting-item-name">Native interface</div><div class="setting-item-description">Use Android's bars, menus and dialogs, in your theme's colors.</div></div>
              <div class="setting-item-control">
                <div class="checkbox-container" class:is-enabled={nativeUi.on} role="switch" aria-checked={nativeUi.on} aria-label="Native interface" tabindex="0"
                  onclick={() => setNativeUi(!nativeUi.on)} onkeydown={(e) => e.key === "Enter" && setNativeUi(!nativeUi.on)}>
                  <input type="checkbox" tabindex="-1" checked={nativeUi.on} />
                </div>
              </div>
            </div>
          {:else if tab === "core"}
            {#each CORE_PLUGINS as [id, name, desc] (id)}
              {@const on = app.corePluginEnabled(id)}
              <div class="setting-item mod-toggle">
                <div class="setting-item-info"><div class="setting-item-name">{name}</div><div class="setting-item-description">{desc}</div></div>
                <div class="setting-item-control">
                  <div class="checkbox-container" class:is-enabled={on} role="switch" aria-checked={on} aria-label={name} tabindex="0"
                    onclick={() => void app.setCorePluginEnabled(id, !on)} onkeydown={(e) => e.key === "Enter" && void app.setCorePluginEnabled(id, !on)}>
                    <input type="checkbox" tabindex="-1" checked={on} />
                  </div>
                </div>
              </div>
            {/each}
          {:else if tab === "daily-notes"}
            {@render pluginText("daily-notes.json", "format", "Date format", "YYYY-MM-DD", "Uses moment.js tokens; may include folders, like YYYY/MM/YYYY-MM-DD.")}
            {@render pluginText("daily-notes.json", "folder", "New file location", "", "Folder for new daily notes.")}
            {@render pluginText("daily-notes.json", "template", "Template file location", "", "For example Templates/Daily.")}
          {:else if tab === "templates"}
            {@render pluginText("templates.json", "folder", "Template folder location", "", "Files in this folder can be inserted as templates.")}
            {@render pluginText("templates.json", "dateFormat", "Date format", "YYYY-MM-DD", "Used for {{date}}.")}
            {@render pluginText("templates.json", "timeFormat", "Time format", "HH:mm", "Used for {{time}}.")}
          {:else if tab === "zk-prefixer"}
            {@render pluginText("zk-prefixer.json", "format", "Unique prefix format", "YYYYMMDDHHmm", "")}
            {@render pluginText("zk-prefixer.json", "folder", "New file location", "", "")}
            {@render pluginText("zk-prefixer.json", "template", "Template file location", "", "")}
          {:else if tab === "sync"}
            <SyncSettings {app} />
          {:else if tab === "file-recovery"}
            {@render pluginText("file-recovery.json", "intervalMinutes", "Snapshot interval (minutes)", "5", "Minimum time between snapshots of the same note.", true)}
            {@render pluginText("file-recovery.json", "keepDays", "History length (days)", "7", "Snapshots older than this are deleted.", true)}
            <div class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Snapshots</div><div class="setting-item-description">Snapshots are stored by Tessera outside the vault.</div></div>
              <div class="setting-item-control"><button onclick={() => { app.settingsOpen = false; app.commands.execute("file-recovery:open"); }}>View</button></div></div>
          {:else}
            <div class="setting-item setting-item-heading"><div class="setting-item-name">Tessera</div></div>
            <p>A local-first Markdown knowledge base. Your notes are plain files in <code>{app.vaultPath}</code>.</p>
            {#if app.platform.appVersion}
              <div class="setting-item">
                <div class="setting-item-info">
                  <div class="setting-item-name">Version {app.platform.appVersion}</div>
                  <div class="setting-item-description">{updates.status || "Updates come from Tessera's releases on GitHub."}</div>
                </div>
                <div class="setting-item-control"><button onclick={() => void checkNow(app, true)}>Check now</button></div>
              </div>
              <div class="setting-item mod-toggle">
                <div class="setting-item-info"><div class="setting-item-name">Check for updates automatically</div><div class="setting-item-description">Once a day, ask GitHub for the latest version. Nothing about you is sent; GitHub sees your IP address.</div></div>
                <div class="setting-item-control">
                  <div class="checkbox-container" class:is-enabled={updates.auto} role="switch" aria-checked={updates.auto} aria-label="Check for updates automatically" tabindex="0"
                    onclick={() => setAutoUpdate(!updates.auto)} onkeydown={(e) => e.key === "Enter" && setAutoUpdate(!updates.auto)}>
                    <input type="checkbox" tabindex="-1" checked={updates.auto} />
                  </div>
                </div>
              </div>
            {/if}
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

{#snippet toggle(t: Toggle)}
  <div class="setting-item mod-toggle">
    <div class="setting-item-info">
      <div class="setting-item-name">{t.name}</div>
      <div class="setting-item-description">{t.desc}</div>
    </div>
    <div class="setting-item-control">
      <div class="checkbox-container" class:is-enabled={a[t.key] === true} role="switch" aria-checked={a[t.key] === true} aria-label={t.name} tabindex="0"
        onclick={() => void app.setAppSetting({ [t.key]: !a[t.key] })}
        onkeydown={(e) => (e.key === "Enter" || e.key === " ") && void app.setAppSetting({ [t.key]: !a[t.key] })}>
        <input type="checkbox" tabindex="-1" checked={a[t.key] === true} />
      </div>
    </div>
  </div>
{/snippet}

{#snippet text(key: "newFileFolderPath" | "attachmentFolderPath", name: string, desc: string)}
  <div class="setting-item">
    <div class="setting-item-info">
      <div class="setting-item-name">{name}</div>
      {#if desc}<div class="setting-item-description">{desc}</div>{/if}
    </div>
    <div class="setting-item-control">
      <input type="text" spellcheck="false" value={a[key]} onchange={(e) => void app.setAppSetting({ [key]: e.currentTarget.value })} />
    </div>
  </div>
{/snippet}

{#snippet pluginText(file: string, key: string, name: string, placeholder: string, desc: string, numeric = false)}
  <div class="setting-item">
    <div class="setting-item-info">
      <div class="setting-item-name">{name}</div>
      {#if desc}<div class="setting-item-description">{desc}</div>{/if}
    </div>
    <div class="setting-item-control">
      <input type="text" spellcheck="false" {placeholder} value={plugin(file)[key] ?? ""}
        onchange={(e) => {
          const v = e.currentTarget.value.trim();
          void app.setPluginSetting(file, { [key]: numeric && v !== "" ? Number(v) : v });
        }} />
    </div>
  </div>
{/snippet}
