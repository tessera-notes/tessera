// Reads and writes JSON files in the vault's config folder (".obsidian" by default).
// Rules: keys Tessera does not know are preserved, writes change only the keys asked for
// (re-reading the latest file first, since Obsidian may have the vault open too), and
// changes made by other programs are picked up live.

import type { DataAdapter } from "./adapter";
import { Events } from "./events";
import { normalizePath } from "./path";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** Obsidian's app.json keys that Tessera uses, with Obsidian's defaults. */
export const APP_DEFAULTS = {
  alwaysUpdateLinks: false,
  newLinkFormat: "shortest" as "shortest" | "relative" | "absolute",
  useMarkdownLinks: false,
  newFileLocation: "root" as "root" | "current" | "folder",
  newFileFolderPath: "",
  attachmentFolderPath: "/",
  defaultViewMode: "source" as "source" | "preview",
  livePreview: true,
  readableLineLength: true,
  strictLineBreaks: false,
  propertiesInDocument: "visible" as "visible" | "hidden" | "source",
  showInlineTitle: true,
  spellcheck: true,
  vimMode: false,
  showLineNumber: false,
  foldHeading: true,
  foldIndent: true,
  autoPairBrackets: true,
  autoPairMarkdown: true,
  smartIndentList: true,
  useTab: true,
  tabSize: 4,
  promptDelete: true,
  trashOption: "system" as "system" | "local" | "none",
  showUnsupportedFiles: false,
  userIgnoreFilters: [] as string[],
};
export type AppSettings = typeof APP_DEFAULTS;

/** Obsidian's appearance.json keys, with defaults. "obsidian" is dark, "moonstone" is light. */
export const APPEARANCE_DEFAULTS = {
  theme: "system" as "obsidian" | "moonstone" | "system",
  cssTheme: "",
  enabledCssSnippets: [] as string[],
  baseFontSize: 16,
  accentColor: "",
  textFontFamily: "",
  interfaceFontFamily: "",
  monospaceFontFamily: "",
};
export type AppearanceSettings = typeof APPEARANCE_DEFAULTS;

/** Core plugins Obsidian enables in a new vault. */
export const DEFAULT_CORE_PLUGINS = [
  "file-explorer",
  "global-search",
  "switcher",
  "graph",
  "backlink",
  "canvas",
  "outgoing-link",
  "tag-pane",
  "properties",
  "page-preview",
  "daily-notes",
  "templates",
  "note-composer",
  "command-palette",
  "editor-status",
  "bookmarks",
  "outline",
  "word-count",
  "file-recovery",
  "sync",
  "bases",
];

type ConfigEvents = { changed: [file: string] };

function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${s.length}:${h >>> 0}`;
}

export class ConfigStore extends Events<ConfigEvents> {
  private data = new Map<string, JsonObject | Json[]>();
  private ownWrites = new Map<string, string>();
  private unwatch: (() => void) | null = null;

  constructor(
    readonly adapter: DataAdapter,
    readonly configDir = ".obsidian",
  ) {
    super();
  }

  private path(file: string) {
    return normalizePath(`${this.configDir}/${file}`);
  }

  /** Load the given files and start watching the config folder. */
  async load(files: string[]): Promise<void> {
    await Promise.all(files.map((f) => this.reload(f)));
    if (this.adapter.watch) {
      this.unwatch = this.adapter.watch((c) => {
        const prefix = this.configDir + "/";
        if (c.kind !== "file" || !c.path.startsWith(prefix)) return;
        void this.changedOnDisk(c.path.slice(prefix.length));
      });
    }
  }

  close() {
    this.unwatch?.();
  }

  /** A config file changed on disk without this store (another program, or
   * sync where nothing watches the disk): load it again and report it,
   * unless it holds what this store last wrote. Files not loaded are left
   * alone. */
  async changedOnDisk(file: string): Promise<void> {
    if (!this.data.has(file)) return;
    const text = await this.adapter.read(this.path(file)).catch(() => null);
    if (text !== null && this.ownWrites.get(file) === hash(text)) return;
    await this.reload(file);
    this.trigger("changed", file);
  }

  /** Re-read one file from disk. Missing or invalid files read as empty. */
  async reload(file: string): Promise<void> {
    const p = this.path(file);
    let value: JsonObject | Json[] = {};
    if (await this.adapter.exists(p)) {
      try {
        const parsed = JSON.parse(await this.adapter.read(p)) as Json;
        if (parsed && typeof parsed === "object") value = parsed;
      } catch {
        // Leave invalid JSON alone on disk; treat as empty until it is fixed.
      }
    }
    this.data.set(file, value);
  }

  /** The raw parsed content of a config file. */
  getRaw(file: string): JsonObject | Json[] {
    return this.data.get(file) ?? {};
  }

  get<T extends Json>(file: string, key: string): T | undefined {
    const d = this.data.get(file);
    if (!d || Array.isArray(d)) return undefined;
    return d[key] as T | undefined;
  }

  /** Set keys in one file. Re-reads the file first so concurrent edits by Obsidian survive. */
  async set(file: string, changes: JsonObject): Promise<void> {
    await this.reload(file);
    const current = this.data.get(file);
    const obj: JsonObject = current && !Array.isArray(current) ? { ...current } : {};
    for (const [k, v] of Object.entries(changes)) obj[k] = v;
    await this.writeRaw(file, obj);
  }

  /** Replace a whole file (for array-shaped files such as community-plugins.json). */
  async writeRaw(file: string, value: JsonObject | Json[]): Promise<void> {
    const p = this.path(file);
    const text = JSON.stringify(value, null, 2);
    if (!(await this.adapter.exists(this.configDir))) await this.adapter.mkdir(this.configDir);
    this.ownWrites.set(file, hash(text));
    await this.adapter.write(p, text);
    this.data.set(file, value);
  }

  // ----- typed views -----

  app(): AppSettings {
    return withDefaults(APP_DEFAULTS, this.getRaw("app.json"));
  }

  appearance(): AppearanceSettings {
    return withDefaults(APPEARANCE_DEFAULTS, this.getRaw("appearance.json"));
  }

  /** Enabled core features. Handles both the object form and the older array form. */
  enabledCorePlugins(): Set<string> {
    const raw = this.getRaw("core-plugins.json");
    if (!Array.isArray(raw) && Object.keys(raw).length === 0) return new Set(DEFAULT_CORE_PLUGINS);
    if (Array.isArray(raw)) return new Set(raw.filter((x): x is string => typeof x === "string"));
    return new Set(
      Object.entries(raw)
        .filter(([, v]) => v === true)
        .map(([k]) => k),
    );
  }

  async setCorePluginEnabled(id: string, enabled: boolean): Promise<void> {
    await this.reload("core-plugins.json");
    const raw = this.getRaw("core-plugins.json");
    if (Array.isArray(raw)) {
      const list = raw.filter((x) => x !== id);
      if (enabled) list.push(id);
      await this.writeRaw("core-plugins.json", list);
    } else {
      await this.set("core-plugins.json", { [id]: enabled });
    }
  }
}

function withDefaults<T extends Record<string, unknown>>(defaults: T, raw: JsonObject | Json[]): T {
  const out = { ...defaults };
  if (Array.isArray(raw)) return out;
  for (const key of Object.keys(defaults) as (keyof T & string)[]) {
    const v = raw[key];
    if (v !== undefined && v !== null && typeof v === typeof defaults[key]) {
      out[key] = v as T[typeof key];
    }
  }
  return out;
}
