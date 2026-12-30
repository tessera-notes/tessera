// The running app for one open vault: services plus reactive UI state.

import {
  ConfigStore,
  FileManager,
  type FileSettings,
  MetadataCache,
  type TAbstractFile,
  TFile,
  Vault,
} from "@tessera-notes/core";
import { getLinkpath, parseLinktext } from "@tessera-notes/markdown";
import {
  type BookmarkItem,
  FileRecovery,
  RECOVERY_DEFAULTS,
  type BookmarksData,
  isBookmarked,
  parseBookmarks,
  removeBookmarks,
  renameInBookmarks,
} from "@tessera-notes/core";
import { BackStack } from "./back-stack";
import { IdbMetadataStore } from "./cache/idb-store";
import { IdbSnapshotStore } from "./cache/idb-snapshots";
import { parseManyInWorker } from "./cache/worker-parser";
import { CommandManager, parseHotkeyOverrides } from "./commands";
import { registerCoreCommands } from "./core-commands";
import type { Platform } from "./platform";
import { SyncController } from "./sync/sync-controller.svelte";
import { ThemeManager } from "./themes";
import { VaultIndex } from "./vault-index";
import { type SavedLayout, Workspace } from "./workspace.svelte";

export interface Notice {
  id: number;
  text: string;
  /** A button on the notice, such as "Download". */
  action?: { label: string; run: () => void };
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmText: string;
  /** More paragraphs under the message; `warning` ones show in the warning colour. */
  details?: { text: string; warning?: boolean }[];
  /** Shows a "Don't ask again" checkbox; called with its state when confirmed. */
  dontAskAgain?: (checked: boolean) => void;
  /** The confirm button deletes or discards something. */
  destructive?: boolean;
  resolve: (ok: boolean) => void;
}

export interface MenuItem {
  title: string;
  icon?: string;
  warning?: boolean;
  action: () => void;
}

export interface MenuRequest {
  x: number;
  y: number;
  items: (MenuItem | "separator")[];
}

export interface SuggestRequest {
  placeholder: string;
  items: { key: string; title: string; note?: string; run: () => void }[];
  emptyText?: string;
  /** Offer to create something named after the typed text (shown last). */
  onCreate?: (query: string) => void;
  createLabel?: string;
}

/** Tessera's own layout file. Obsidian's workspace.json is never written (design 8.1). */
export const LAYOUT_FILE = "tessera-workspace.json";

/** Config files Tessera reads from the vault's .obsidian folder. */
export const CONFIG_FILES = [
  "app.json",
  "appearance.json",
  "core-plugins.json",
  "hotkeys.json",
  "daily-notes.json",
  "templates.json",
  "zk-prefixer.json",
  "bookmarks.json",
  "types.json",
  "file-recovery.json",
  "page-preview.json",
  LAYOUT_FILE,
];

export class TesseraApp {
  readonly vault: Vault;
  readonly metadataCache: MetadataCache;
  readonly fileManager: FileManager;
  readonly config: ConfigStore;
  readonly workspace: Workspace;
  readonly commands: CommandManager;
  readonly index: VaultIndex;
  readonly themes: ThemeManager;
  /** Snapshots for file recovery (null where IndexedDB is unavailable). */
  readonly recovery: FileRecovery | null;
  readonly sync: SyncController;
  recoveryOpen = $state<string | null | false>(false);
  /** The file whose version history is open. */
  historyFile = $state.raw<TFile | null>(null);
  deletedOpen = $state(false);
  /** Which full-screen prompt is open. */
  prompt = $state<"palette" | "switcher" | null>(null);
  /** What Android's back button closes, most recent first. */
  readonly backStack = new BackStack();
  /** The phone tab switcher is open. */
  tabSwitcherOpen = $state(false);
  /** A generic pick-one prompt (templates, merge target...). */
  suggest = $state.raw<SuggestRequest | null>(null);
  /** The search pane's query. */
  searchQuery = $state("");
  /** Bumped to ask the search pane to focus its input. */
  focusSearch = $state(0);
  /** Bumped to ask the file explorer to scroll to the active file. */
  revealFile = $state(0);

  /** Bumped on any change to the file tree, so components can re-derive. */
  treeVersion = $state(0);
  /** Bumped when settings change. */
  settingsVersion = $state(0);
  notices = $state<Notice[]>([]);
  confirmRequest = $state<ConfirmRequest | null>(null);
  settingsOpen = $state(false);
  /** The settings tab to show when settings open next (then cleared). */
  settingsTab = $state<string | null>(null);
  menu = $state<MenuRequest | null>(null);
  /** Start accepting an invite link (set by the app shell). */
  onInvite: ((link: string) => void) | null = null;
  private noticeId = 0;
  private cleanups: (() => void)[] = [];

  private constructor(
    readonly platform: Platform,
    readonly vaultPath: string,
  ) {
    const adapter = platform.createAdapter(vaultPath);
    this.vault = new Vault(adapter);
    this.config = new ConfigStore(adapter);
    this.metadataCache = new MetadataCache(this.vault, {
      store: typeof indexedDB !== "undefined" ? new IdbMetadataStore(vaultPath) : undefined,
      parseMany: typeof Worker !== "undefined" ? parseManyInWorker : undefined,
    });
    this.fileManager = new FileManager(
      this.vault,
      this.metadataCache,
      () => this.fileSettings(),
      (count) =>
        this.confirm(
          "Update links?",
          `Update ${count} link${count === 1 ? "" : "s"} to the renamed file?`,
          "Update",
        ),
    );
    this.index = new VaultIndex(this.vault, this.metadataCache);
    this.themes = new ThemeManager(this);
    this.recovery =
      typeof indexedDB !== "undefined"
        ? new FileRecovery(this.vault, new IdbSnapshotStore(vaultPath), () =>
            this.pluginSettings("file-recovery.json", RECOVERY_DEFAULTS),
          )
        : null;
    this.workspace = new Workspace(this);
    this.commands = new CommandManager(platform.os === "mac");
    this.sync = new SyncController(this);
  }

  static async open(platform: Platform, vaultPath: string): Promise<TesseraApp> {
    const app = new TesseraApp(platform, vaultPath);
    await app.config.load(CONFIG_FILES);
    registerCoreCommands(app);
    const loadHotkeys = () =>
      app.commands.setOverrides(parseHotkeyOverrides(app.config.getRaw("hotkeys.json")));
    loadHotkeys();
    app.config.on("changed", (file) => file === "hotkeys.json" && loadHotkeys());
    await app.vault.load();
    await app.metadataCache.initialize();
    const bump = () => app.treeVersion++;
    app.vault.on("create", bump);
    app.vault.on("delete", bump);
    app.vault.on("rename", bump);
    app.metadataCache.on("resolved", bump);
    app.config.on("changed", () => app.settingsVersion++);
    if (app.recovery && app.corePluginEnabled("file-recovery")) app.recovery.start();
    await app.restoreLayout();
    await app.themes.apply();
    app.themes.watch();
    app.config.on("changed", (file) => file === "appearance.json" && void app.themes.apply());
    app.cleanups.push(() => app.themes.dispose());
    app.vault.on("rename", (f, old) => {
      const { data, changed } = renameInBookmarks(app.bookmarks(), old, f.path);
      if (changed) void app.saveBookmarks(data);
    });
    // Where files cannot be watched (Android), look for outside changes on resume and every few
    // seconds while open.
    if (!app.vault.adapter.watch) {
      const rescan = () => void app.vault.rescan().catch(() => {});
      const off = platform.onResume?.(rescan);
      const timer = setInterval(rescan, 10_000);
      app.cleanups.push(
        () => clearInterval(timer),
        () => off?.(),
      );
    }
    // Sync starts in the background; the vault is usable straight away.
    if (typeof indexedDB !== "undefined") void app.sync.init();
    return app;
  }

  close() {
    this.sync.dispose();
    void this.metadataCache.flush();
    this.recovery?.stop();
    for (const c of this.cleanups) c();
    this.workspace.closeAll();
    this.vault.close();
    this.config.close();
  }

  get name() {
    return this.vault.getName();
  }

  fileSettings(): FileSettings {
    const a = this.config.app();
    return {
      alwaysUpdateLinks: a.alwaysUpdateLinks,
      newLinkFormat: a.newLinkFormat,
      useMarkdownLinks: a.useMarkdownLinks,
      newFileLocation: a.newFileLocation,
      newFileFolderPath: a.newFileFolderPath,
      attachmentFolderPath: a.attachmentFolderPath,
    };
  }

  async setAppSetting(changes: Record<string, string | number | boolean>) {
    await this.config.set("app.json", changes);
    this.settingsVersion++;
  }

  async setPluginSetting(file: string, changes: Record<string, string | number | boolean>) {
    await this.config.set(file, changes);
    this.settingsVersion++;
  }

  async setCorePluginEnabled(id: string, enabled: boolean) {
    // Write the full list the first time, so Obsidian sees the same set.
    if (Object.keys(this.config.getRaw("core-plugins.json")).length === 0) {
      const all: Record<string, boolean> = {};
      for (const p of this.config.enabledCorePlugins()) all[p] = true;
      await this.config.writeRaw("core-plugins.json", all);
    }
    await this.config.setCorePluginEnabled(id, enabled);
    this.settingsVersion++;
  }

  async setAppearanceSetting(changes: Record<string, string | number | boolean | string[]>) {
    await this.config.set("appearance.json", changes);
    this.settingsVersion++;
    await this.themes.apply();
  }

  /** Open the search pane with a query. */
  openSearch(query: string) {
    this.searchQuery = query;
    this.workspace.leftOpen = true;
    this.workspace.leftTab = "search";
    this.focusSearch++;
  }

  // ----- user feedback -----

  showMenu(e: MouseEvent, items: (MenuItem | "separator")[]) {
    e.preventDefault();
    e.stopPropagation();
    // Native interface on phones: an Android popup, anchored 8 px above the
    // top of the button that opened it.
    const button = (e.target as Element | null)?.closest?.("button, .clickable-icon");
    if (document.body.classList.contains("mod-native-ui") && button) {
      const r = button.getBoundingClientRect();
      this.menu = { x: r.right, y: Math.max(0, r.top - 8), items };
      return;
    }
    this.menu = { x: e.clientX, y: e.clientY, items };
  }

  notice(text: string, ms = 4000, action?: Notice["action"]) {
    const id = ++this.noticeId;
    this.notices.push({ id, text, ...(action ? { action } : {}) });
    setTimeout(() => (this.notices = this.notices.filter((n) => n.id !== id)), ms);
  }

  /** Android back: close the topmost open thing (menus and dialogs first,
   * then what is on the back stack: settings pages, the tab switcher,
   * drawers), else go back in the note history. False when nothing was left. */
  handleBack(): boolean {
    if (this.menu) return (this.menu = null), true;
    if (this.confirmRequest) return this.confirmRequest.resolve(false), true;
    if (this.suggest) return (this.suggest = null), true;
    if (this.historyFile) return (this.historyFile = null), true;
    if (this.recoveryOpen !== false) return (this.recoveryOpen = false), true;
    if (this.deletedOpen) return (this.deletedOpen = false), true;
    if (this.prompt) return (this.prompt = null), true;
    if (this.backStack.handle()) return true;
    if (this.settingsOpen) return (this.settingsOpen = false), true;
    if (this.workspace.leftOpen && this.platform.isMobile) return (this.workspace.leftOpen = false), true;
    if (this.workspace.rightOpen && this.platform.isMobile) return (this.workspace.rightOpen = false), true;
    if (this.workspace.canGo(-1)) return void this.workspace.go(-1), true;
    return false;
  }

  confirm(
    title: string,
    message: string,
    confirmText = "OK",
    extra: Pick<ConfirmRequest, "details" | "dontAskAgain" | "destructive"> = {},
  ): Promise<boolean> {
    return new Promise((resolve) => {
      this.confirmRequest = {
        title,
        message,
        confirmText,
        destructive: confirmText === "Delete",
        ...extra,
        resolve: (ok) => {
          this.confirmRequest = null;
          resolve(ok);
        },
      };
    });
  }

  corePluginEnabled(id: string): boolean {
    void this.settingsVersion;
    return this.config.enabledCorePlugins().has(id);
  }

  /** Settings of a core plugin file merged over defaults. */
  pluginSettings<T extends object>(file: string, defaults: T): T {
    void this.settingsVersion;
    const raw = this.config.getRaw(file);
    const out = { ...defaults };
    if (Array.isArray(raw)) return out;
    for (const k of Object.keys(defaults) as (keyof T & string)[]) {
      const v = raw[k];
      if (typeof v === typeof defaults[k]) (out as Record<string, unknown>)[k] = v;
    }
    return out;
  }

  // ----- layout -----

  private layoutTimer: ReturnType<typeof setTimeout> | null = null;

  async restoreLayout() {
    if (this.platform.isMobile) return;
    const raw = this.config.getRaw(LAYOUT_FILE) as unknown as SavedLayout;
    if (!raw || Array.isArray(raw) || !raw.main) return;
    try {
      await this.workspace.restore(raw);
    } catch {
      // A broken layout file must never stop the vault from opening.
    }
  }

  /** Save the layout soon (debounced). */
  scheduleLayoutSave() {
    if (this.platform.isMobile) return;
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    this.layoutTimer = setTimeout(() => void this.saveLayout(), 1000);
  }

  async saveLayout() {
    if (this.platform.isMobile) return;
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    this.layoutTimer = null;
    const data = this.workspace.serialize();
    const current = JSON.stringify(this.config.getRaw(LAYOUT_FILE));
    if (current === JSON.stringify(data)) return;
    await this.config.writeRaw(LAYOUT_FILE, data as never).catch(() => {});
  }

  // ----- bookmarks -----

  bookmarks(): BookmarksData {
    void this.settingsVersion;
    return parseBookmarks(this.config.getRaw("bookmarks.json"));
  }

  async saveBookmarks(data: BookmarksData) {
    await this.config.reload("bookmarks.json");
    const raw = this.config.getRaw("bookmarks.json");
    const base = Array.isArray(raw) ? {} : raw;
    await this.config.writeRaw("bookmarks.json", { ...base, items: data.items } as never);
    this.settingsVersion++;
  }

  isBookmarked(path: string, subpath = "") {
    return isBookmarked(this.bookmarks(), path, subpath);
  }

  async toggleBookmark(item: BookmarkItem) {
    const data = this.bookmarks();
    if (item.path !== undefined && isBookmarked(data, item.path, item.subpath ?? "")) {
      await this.saveBookmarks(
        removeBookmarks(
          data,
          (it) =>
            it.type === item.type &&
            it.path === item.path &&
            (it.subpath ?? "") === (item.subpath ?? ""),
        ),
      );
    } else {
      await this.saveBookmarks({ ...data, items: [...data.items, item] });
    }
  }

  // ----- files -----

  /** Open a link the way Obsidian does: existing file, or create the note if it is missing. */
  async openLinkText(linktext: string, sourcePath: string, newLeaf = false) {
    const { path, subpath } = parseLinktext(linktext);
    let file: TFile | null = path
      ? this.metadataCache.getFirstLinkpathDest(path, sourcePath)
      : this.vault.getFileByPath(sourcePath);
    if (!file) {
      if (!path) return;
      const folder = this.fileManager.getNewFileParent(sourcePath);
      const target = path.includes("/")
        ? `${path}${/\.[a-z0-9]+$/i.test(path) ? "" : ".md"}`
        : `${folder.isRoot() ? "" : folder.path + "/"}${path}.md`;
      try {
        file = await this.vault.create(target, "");
      } catch (e) {
        this.notice(`Could not create "${target}": ${(e as Error).message}`);
        return;
      }
    }
    await this.workspace.openFile(file, { newLeaf, subpath });
  }

  async createNewNote(folderPath?: string, open = true): Promise<TFile> {
    const active = this.workspace.activeFile;
    const parent = folderPath ?? this.fileManager.getNewFileParent(active?.path ?? "").path;
    const path = this.fileManager.getAvailablePath(parent, "Untitled", "md");
    const file = await this.vault.create(path, "");
    if (open) await this.workspace.openFile(file, { newLeaf: false, focusTitle: true });
    return file;
  }

  async createNewFolder(parentPath: string): Promise<string> {
    const path = this.fileManager.getAvailablePath(parentPath, "Untitled", "");
    await this.vault.createFolder(path);
    return path;
  }

  async deleteFile(file: TAbstractFile) {
    const a = this.config.app();
    if (a.promptDelete) {
      // Worded as Obsidian's dialog: where the file goes, and links that would break.
      const where =
        a.trashOption === "none"
          ? "It will be deleted permanently."
          : a.trashOption === "system"
            ? "It will be moved to your system trash."
            : "It will be moved to the vault's .trash folder.";
      let links = 0;
      if (file instanceof TFile) {
        const resolved = this.metadataCache.resolvedLinks;
        for (const src in resolved) if (src !== file.path) links += resolved[src]?.[file.path] ?? 0;
      }
      const details: { text: string; warning?: boolean }[] = [{ text: where }];
      if (links) details.push({ text: `There ${links === 1 ? "is" : "are"} currently ${links} ${links === 1 ? "link" : "links"} pointing to this file.`, warning: true });
      let skipNextTime = false;
      const ok = await this.confirm("Delete file", `Are you sure you want to delete "${file.name}"?`, "Delete", {
        details,
        dontAskAgain: (checked) => (skipNextTime = checked),
      });
      if (!ok) return;
      if (skipNextTime) await this.setAppSetting({ promptDelete: false });
    }
    // Keep a last snapshot of deleted notes.
    if (file instanceof TFile && file.extension === "md" && this.recovery) {
      await this.recovery
        .snapshotContent(file.path, await this.vault.cachedRead(file), true)
        .catch(() => {});
    }
    if (a.trashOption === "none") await this.vault.delete(file);
    else await this.vault.trash(file, a.trashOption === "system");
  }

  async renameFile(file: TAbstractFile, newName: string) {
    const name = newName.trim();
    if (!name || /[\\/:]/.test(name)) {
      this.notice("File names cannot be empty or contain \\ / or :");
      return;
    }
    const ext = file instanceof TFile ? file.extension : "";
    const finalName = ext && !name.toLowerCase().endsWith(`.${ext}`) ? `${name}.${ext}` : name;
    const parent = file.parent?.isRoot() ? "" : `${file.parent?.path}/`;
    try {
      await this.fileManager.renameFile(file, `${parent}${finalName}`);
    } catch (e) {
      this.notice((e as Error).message);
    }
  }

  /** Does a link from `sourcePath` resolve? */
  linkExists(linktext: string, sourcePath: string) {
    const lp = getLinkpath(linktext);
    return lp === "" || !!this.metadataCache.getFirstLinkpathDest(lp, sourcePath);
  }
}
