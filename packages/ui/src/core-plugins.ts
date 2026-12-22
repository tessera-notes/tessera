// Commands for daily notes, templates, unique notes and random notes.

import {
  applyTemplate,
  DAILY_DEFAULTS,
  formatDate,
  getOrCreateDailyNote,
  listDailyNotes,
  listTemplates,
  randomNote,
  TEMPLATE_DEFAULTS,
  UNIQUE_DEFAULTS,
  uniqueNotePath,
  findTemplate,
} from "@tessera-notes/core";
import type { TesseraApp } from "./app.svelte";

export function registerCorePluginCommands(app: TesseraApp) {
  const c = app.commands;
  const ws = app.workspace;
  const daily = () => app.pluginSettings("daily-notes.json", DAILY_DEFAULTS);
  const templates = () => app.pluginSettings("templates.json", TEMPLATE_DEFAULTS);
  const unique = () => app.pluginSettings("zk-prefixer.json", UNIQUE_DEFAULTS);
  const enabled = (id: string) => (checking: boolean, run: () => void) => {
    if (!app.corePluginEnabled(id)) return false;
    if (!checking) run();
    return true;
  };

  const openDaily = async (date: Date) => {
    try {
      const { file } = await getOrCreateDailyNote(app.vault, date, daily(), templates());
      await ws.openFile(file);
    } catch (e) {
      app.notice(`Could not open the daily note: ${(e as Error).message}`);
    }
  };

  c.add({
    id: "daily-notes",
    name: "Daily notes: Open today's daily note",
    icon: "calendar-days",
    checkCallback: (ch) => enabled("daily-notes")(ch, () => void openDaily(new Date())),
  });
  const step = (dir: 1 | -1) => (checking: boolean) => {
    const f = ws.activeFile;
    if (!f || !app.corePluginEnabled("daily-notes")) return false;
    const list = listDailyNotes(app.vault, daily());
    const i = list.findIndex((x) => x.file === f);
    if (i < 0) return false;
    const next = list[i + dir];
    if (!checking) {
      if (next) void ws.openFile(next.file);
      else app.notice(dir < 0 ? "No earlier daily note." : "No later daily note.");
    }
    return true;
  };
  c.add({
    id: "daily-notes:goto-prev",
    name: "Daily notes: Open previous daily note",
    checkCallback: step(-1),
  });
  c.add({
    id: "daily-notes:goto-next",
    name: "Daily notes: Open next daily note",
    checkCallback: step(1),
  });

  const insertText = (text: string) => {
    const view = ws.activeMarkdownView?.sourceEditorView();
    if (!view) return false;
    view.dispatch(view.state.replaceSelection(text));
    view.focus();
    return true;
  };
  const editorAvailable = () => !!ws.activeMarkdownView?.sourceEditorView();

  c.add({
    id: "insert-template",
    name: "Templates: Insert template",
    checkCallback: (checking) => {
      if (!app.corePluginEnabled("templates") || !editorAvailable()) return false;
      if (checking) return true;
      const t = templates();
      if (!t.folder) {
        app.notice("Set a template folder in Settings, Templates first.");
        return true;
      }
      const files = listTemplates(app.vault, t.folder);
      app.suggest = {
        placeholder: "Choose a template...",
        emptyText: `No templates in "${t.folder}".`,
        items: files.map((f) => ({
          key: f.path,
          title: f.path.slice(t.folder.replace(/\/$/, "").length + 1).replace(/\.md$/, ""),
          run: async () => {
            const title = ws.activeFile?.basename ?? "";
            insertText(applyTemplate(await app.vault.read(f), { title, date: new Date() }, t));
          },
        })),
      };
      return true;
    },
  });
  c.add({
    id: "insert-current-date",
    name: "Templates: Insert current date",
    checkCallback: (ch) =>
      app.corePluginEnabled("templates") && editorAvailable()
        ? (ch || insertText(formatDate(new Date(), templates().dateFormat)), true)
        : false,
  });
  c.add({
    id: "insert-current-time",
    name: "Templates: Insert current time",
    checkCallback: (ch) =>
      app.corePluginEnabled("templates") && editorAvailable()
        ? (ch || insertText(formatDate(new Date(), templates().timeFormat)), true)
        : false,
  });

  c.add({
    id: "zk-prefixer",
    name: "Unique note creator: Create new unique note",
    checkCallback: (ch) =>
      enabled("zk-prefixer")(ch, async () => {
        const s = unique();
        const date = new Date();
        const path = uniqueNotePath(app.vault, date, s);
        const tpl = findTemplate(app.vault, s.template);
        const title = path.split("/").pop()!.replace(/\.md$/, "");
        const content = tpl
          ? applyTemplate(await app.vault.read(tpl), { title, date }, templates())
          : "";
        const file = await app.vault.create(path, content);
        await ws.openFile(file);
      }),
  });

  c.add({
    id: "bookmarks:open",
    name: "Bookmarks: Show bookmarks",
    checkCallback: (ch) =>
      enabled("bookmarks")(ch, () => {
        ws.leftOpen = true;
        ws.leftTab = "bookmarks";
      }),
  });
  c.add({
    id: "bookmarks:bookmark-current-view",
    name: "Bookmarks: Bookmark (or remove) the current file",
    checkCallback: (ch) => {
      const f = ws.activeFile;
      if (!f || !app.corePluginEnabled("bookmarks")) return false;
      if (!ch) void app.toggleBookmark({ type: "file", ctime: Date.now(), path: f.path });
      return true;
    },
  });
  c.add({
    id: "bookmarks:bookmark-current-search",
    name: "Bookmarks: Bookmark the current search",
    checkCallback: (ch) => {
      const q = app.searchQuery.trim();
      if (!q || !app.corePluginEnabled("bookmarks")) return false;
      if (!ch) void app.toggleBookmark({ type: "search", ctime: Date.now(), query: q });
      return true;
    },
  });

  c.add({
    id: "file-recovery:open",
    name: "File recovery: Open local history",
    checkCallback: (ch) => {
      if (!app.recovery || !app.corePluginEnabled("file-recovery")) return false;
      if (!ch) app.recoveryOpen = ws.activeFile?.path ?? null;
      return true;
    },
  });

  c.add({
    id: "random-note",
    name: "Random note: Open random note",
    checkCallback: (ch) =>
      enabled("random-note")(ch, () => {
        const f = randomNote(app.vault, ws.activeFile);
        if (f) void ws.openFile(f);
      }),
  });
}
