// Built-in commands, using Obsidian's command ids so hotkeys.json overrides apply.

import { editorCommands } from "@tessera-notes/editor";
import type { TesseraApp } from "./app.svelte";
import type { Hotkey } from "./commands";
import { registerComposerCommands } from "./composer-commands";
import { registerCorePluginCommands } from "./core-plugins";
import { printNote } from "./print";
import { KEYS_NOT_LOADED } from "./sync/sync-controller.svelte";

const hk = (key: string, ...modifiers: Hotkey["modifiers"]): Hotkey[] => [{ key, modifiers }];

/** Default hotkeys for editor commands, as in Obsidian. */
const EDITOR_DEFAULTS: Record<string, Hotkey[]> = {
  "editor:toggle-bold": hk("B", "Mod"),
  "editor:toggle-italics": hk("I", "Mod"),
  "editor:toggle-checklist-status": hk("Enter", "Mod"),
  "editor:open-search": hk("F", "Mod"),
  "editor:open-search-replace": hk("H", "Mod"),
};

export function registerCoreCommands(app: TesseraApp) {
  const ws = app.workspace;
  const c = app.commands;
  const md = () => ws.activeMarkdownView;

  c.add({
    id: "command-palette:open",
    name: "Command palette: Open command palette",
    hotkeys: hk("P", "Mod"),
    callback: () => void (app.prompt = "palette"),
  });
  c.add({
    id: "switcher:open",
    name: "Quick switcher: Open quick switcher",
    hotkeys: hk("O", "Mod"),
    callback: () => void (app.prompt = "switcher"),
  });
  c.add({
    id: "global-search:open",
    name: "Search: Search in all files",
    hotkeys: hk("F", "Mod", "Shift"),
    callback: () => {
      ws.leftOpen = true;
      ws.leftTab = "search";
      app.focusSearch++;
    },
  });
  c.add({
    id: "file-explorer:new-file",
    name: "Create new note",
    hotkeys: hk("N", "Mod"),
    callback: () => void app.createNewNote(),
  });
  c.add({
    id: "file-explorer:new-file-in-new-pane",
    name: "Create note in new tab",
    hotkeys: hk("N", "Mod", "Shift"),
    callback: () => {
      ws.newTab();
      void app.createNewNote();
    },
  });
  c.add({
    id: "workspace:close",
    name: "Close current tab",
    hotkeys: hk("W", "Mod"),
    checkCallback: (checking) => {
      const leaf = ws.activeLeaf;
      if (!leaf) return false;
      if (!checking) void ws.closeLeaf(leaf);
      return true;
    },
  });
  c.add({
    id: "workspace:new-tab",
    name: "New tab",
    hotkeys: hk("T", "Mod"),
    callback: () => void ws.newTab(),
  });
  const cycle = (dir: 1 | -1) => () => {
    const leaves = ws.activeGroup.leaves;
    const i = leaves.findIndex((l) => l.id === ws.activeId);
    const n = leaves.length;
    const next = leaves[(i + dir + n) % n];
    if (next) ws.setActive(next);
  };
  const splitCmd = (direction: "vertical" | "horizontal") => (checking: boolean) => {
    if (app.platform.isMobile) return false;
    if (!checking) void ws.split(direction);
    return true;
  };
  c.add({
    id: "workspace:split-vertical",
    name: "Split right",
    checkCallback: splitCmd("vertical"),
  });
  c.add({
    id: "workspace:split-horizontal",
    name: "Split down",
    checkCallback: splitCmd("horizontal"),
  });
  c.add({
    id: "workspace:close-others",
    name: "Close all other tabs",
    checkCallback: (checking) => {
      const leaf = ws.activeLeaf;
      if (!leaf) return false;
      if (!checking)
        for (const l of [...ws.activeGroup.leaves])
          if (l !== leaf && !l.pinned) void ws.closeLeaf(l);
      return true;
    },
  });
  c.add({
    id: "workspace:next-tab",
    name: "Go to next tab",
    hotkeys: hk("Tab", "Ctrl"),
    callback: cycle(1),
  });
  c.add({
    id: "workspace:previous-tab",
    name: "Go to previous tab",
    hotkeys: hk("Tab", "Ctrl", "Shift"),
    callback: cycle(-1),
  });
  c.add({
    id: "workspace:toggle-pin",
    name: "Toggle pin",
    checkCallback: (checking) => {
      const leaf = ws.activeLeaf;
      if (!leaf) return false;
      if (!checking) leaf.pinned = !leaf.pinned;
      return true;
    },
  });
  c.add({
    id: "markdown:toggle-preview",
    name: "Toggle reading view",
    hotkeys: hk("E", "Mod"),
    checkCallback: (checking) => {
      const v = md();
      if (!v) return false;
      if (!checking) v.toggleMode();
      return true;
    },
  });
  c.add({
    id: "editor:toggle-source",
    name: "Toggle Live Preview/Source mode",
    callback: () => void app.setAppSetting({ livePreview: !app.config.app().livePreview }),
  });
  c.add({
    id: "app:open-settings",
    name: "Open settings",
    hotkeys: hk(",", "Mod"),
    callback: () => void (app.settingsOpen = true),
  });
  c.add({
    id: "app:go-back",
    name: "Navigate back",
    hotkeys: hk("ArrowLeft", "Mod", "Alt"),
    checkCallback: (checking) => {
      if (!ws.canGo(-1)) return false;
      if (!checking) void ws.go(-1);
      return true;
    },
  });
  c.add({
    id: "app:go-forward",
    name: "Navigate forward",
    hotkeys: hk("ArrowRight", "Mod", "Alt"),
    checkCallback: (checking) => {
      if (!ws.canGo(1)) return false;
      if (!checking) void ws.go(1);
      return true;
    },
  });
  c.add({
    id: "app:toggle-left-sidebar",
    name: "Toggle left sidebar",
    callback: () => void (ws.leftOpen = !ws.leftOpen),
  });
  c.add({
    id: "app:toggle-right-sidebar",
    name: "Toggle right sidebar",
    callback: () => void (ws.rightOpen = !ws.rightOpen),
  });
  c.add({
    id: "file-explorer:open",
    name: "Files: Show file explorer",
    callback: () => {
      ws.leftOpen = true;
      ws.leftTab = "files";
    },
  });
  c.add({
    id: "file-explorer:reveal-active-file",
    name: "Files: Reveal current file in navigation",
    checkCallback: (checking) => {
      if (!ws.activeFile) return false;
      if (!checking) {
        ws.leftOpen = true;
        ws.leftTab = "files";
        app.revealFile++;
      }
      return true;
    },
  });
  // Version history and deleted files, for a folder that syncs.
  const withHistory = (checking: boolean, open: () => void) => {
    if (!app.sync.connection) return false;
    if (!checking) {
      if (app.sync.loadedKeys) open();
      else app.notice(KEYS_NOT_LOADED);
    }
    return true;
  };
  c.add({
    id: "sync:open-history",
    name: "Open version history",
    checkCallback: (checking) => {
      const f = ws.activeFile;
      return !!f && withHistory(checking, () => (app.historyFile = f));
    },
  });
  c.add({
    id: "sync:open-deleted",
    name: "Show deleted files",
    checkCallback: (checking) => withHistory(checking, () => (app.deletedOpen = true)),
  });
  c.add({
    id: "app:delete-file",
    name: "Delete current file",
    checkCallback: (checking) => {
      const f = ws.activeFile;
      if (!f) return false;
      if (!checking) void app.deleteFile(f);
      return true;
    },
  });
  c.add({
    id: "workspace:edit-file-title",
    name: "Rename file",
    hotkeys: hk("F2"),
    checkCallback: (checking) => {
      const v = md();
      if (!v) return false;
      if (!checking) v.focusTitle();
      return true;
    },
  });
  c.add({
    id: "backlink:open",
    name: "Backlinks: Show backlinks",
    callback: () => ws.revealSidebar("backlinks"),
  });
  c.add({
    id: "outgoing-links:open",
    name: "Outgoing links: Show outgoing links",
    callback: () => ws.revealSidebar("outgoing"),
  });
  c.add({
    id: "tag-pane:open",
    name: "Tags view: Show tags",
    callback: () => ws.revealSidebar("tags"),
  });
  c.add({
    id: "outline:open",
    name: "Outline: Show outline",
    callback: () => ws.revealSidebar("outline"),
  });

  c.add({
    id: "properties:open",
    name: "Properties view: Show file properties",
    callback: () => ws.revealSidebar("properties"),
  });
  c.add({
    id: "markdown:add-metadata-property",
    name: "Add file property",
    hotkeys: hk(";", "Mod"),
    checkCallback: (checking) => {
      const v = md();
      if (!v) return false;
      if (!checking) v.addProperty();
      return true;
    },
  });

  c.add({
    id: "workspace:export-pdf",
    name: "Export to PDF...",
    checkCallback: (checking) => {
      if (!md() || !app.platform.exportPdf) return false;
      if (!checking) void printNote(app, "pdf");
      return true;
    },
  });
  c.add({
    id: "tessera:print",
    name: "Print current note",
    checkCallback: (checking) => {
      if (!md() || app.platform.isMobile) return false;
      if (!checking) void printNote(app, "print");
      return true;
    },
  });

  registerCorePluginCommands(app);
  registerComposerCommands(app);

  for (const [id, cmd] of Object.entries(editorCommands)) {
    c.add({
      id,
      name: cmd.name,
      hotkeys: EDITOR_DEFAULTS[id],
      checkCallback: (checking) => {
        const view = md()?.sourceEditorView();
        if (!view) return false;
        if (!checking) {
          cmd.run(view);
          view.focus();
        }
        return true;
      },
    });
  }
}
