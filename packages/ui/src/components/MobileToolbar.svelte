<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();

  /** The toolbar used unless app.json has mobileToolbarCommands: Obsidian
   * 1.16's order, for the commands Tessera has. */
  const DEFAULTS = [
    "editor:undo",
    "editor:redo",
    "editor:insert-wikilink",
    "editor:insert-tag",
    "editor:toggle-bold",
    "editor:toggle-italics",
    "editor:toggle-strikethrough",
    "editor:toggle-checklist-status",
    "editor:toggle-bullet-list",
    "editor:toggle-numbered-list",
    "editor:indent-list",
    "editor:unindent-list",
    "editor:toggle-highlight",
    "editor:toggle-code",
    "insert-template",
  ];
  const ICONS: Record<string, string> = {
    "editor:insert-wikilink": "brackets",
    "editor:insert-tag": "hash",
    "editor:toggle-checklist-status": "square-check",
    "editor:toggle-bullet-list": "list",
    "editor:toggle-numbered-list": "list-ordered",
    "editor:indent-list": "indent-increase",
    "editor:unindent-list": "indent-decrease",
    "editor:toggle-bold": "bold",
    "editor:toggle-italics": "italic",
    "editor:toggle-strikethrough": "strikethrough",
    "editor:toggle-highlight": "highlighter",
    "editor:toggle-code": "code",
    "editor:undo": "undo-2",
    "editor:redo": "redo-2",
    "insert-template": "files",
    "editor:open-search": "search",
  };

  const ids = $derived.by(() => {
    void app.settingsVersion;
    const raw = app.config.getRaw("app.json") as Record<string, unknown>;
    const list = raw && !Array.isArray(raw) ? raw["mobileToolbarCommands"] : null;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : DEFAULTS;
  });

  // Show while a note is being edited (keyboard up).
  let editing = $state(false);
  $effect(() => {
    const update = () => {
      const el = document.activeElement;
      editing = !!el?.closest(".cm-editor") && !el.closest(".metadata-container");
    };
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", () => setTimeout(update, 0));
    return () => document.removeEventListener("focusin", update);
  });
</script>

{#if editing}
  <div class="mobile-toolbar" role="toolbar" aria-label="Editing toolbar">
    <div class="mobile-toolbar-options-container">
      <div class="mobile-toolbar-options-list-container mod-raised">
        <div class="mobile-toolbar-options-list">
          {#each ids.filter((id) => app.commands.get(id)) as id (id)}
            <button class="mobile-toolbar-option clickable-icon" data-command={id} aria-label={app.commands.get(id)?.name}
              onpointerdown={(e) => e.preventDefault()}
              onclick={() => app.commands.execute(id)}>
              <Icon name={ICONS[id] ?? "terminal"} size={20} />
            </button>
          {/each}
          <button class="mobile-toolbar-option clickable-icon" aria-label="Hide keyboard" onpointerdown={(e) => e.preventDefault()}
            onclick={() => (document.activeElement as HTMLElement | null)?.blur()}><Icon name="keyboard-off" size={20} /></button>
        </div>
      </div>
    </div>
  </div>
{/if}
