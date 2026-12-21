<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();
  let tab = $state<"editor" | "files" | "appearance" | "about">("editor");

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
  ];
  const fileToggles: Toggle[] = [
    { key: "alwaysUpdateLinks", name: "Automatically update internal links", desc: "Update links without asking when renaming or moving a file." },
    { key: "useMarkdownLinks", name: "Use Markdown links", desc: "Insert [text](link) style links instead of [[wikilinks]]." },
    { key: "promptDelete", name: "Confirm file deletion", desc: "Ask before deleting a file." },
    { key: "showUnsupportedFiles", name: "Detect all file extensions", desc: "Show files of every type in the file explorer." },
  ];

  function close() {
    app.settingsOpen = false;
  }
</script>

<svelte:window onkeydown={(e) => app.settingsOpen && e.key === "Escape" && close()} />

{#if app.settingsOpen}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation" onclick={close}></div>
    <div class="modal mod-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <button class="modal-close-button" aria-label="Close" onclick={close}><Icon name="x" /></button>
      <div class="vertical-tab-header">
        <div class="vertical-tab-header-group">
          <div class="vertical-tab-header-group-title">Options</div>
          {#each [["editor", "Editor"], ["files", "Files and links"], ["appearance", "Appearance"], ["about", "About"]] as [id, title] (id)}
            <div class="vertical-tab-nav-item" class:is-active={tab === id} role="tab" tabindex="0" aria-selected={tab === id}
              onclick={() => (tab = id as typeof tab)} onkeydown={(e) => e.key === "Enter" && (tab = id as typeof tab)}>{title}</div>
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
          {:else}
            <div class="setting-item setting-item-heading"><div class="setting-item-name">Tessera</div></div>
            <p>A local-first Markdown knowledge base. Your notes are plain files in <code>{app.vaultPath}</code>.</p>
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
