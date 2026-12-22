// Community themes (.obsidian/themes/<Name>/theme.css) and CSS snippets (.obsidian/snippets/*.css),
// applied the way Obsidian does: the theme after the app's styles, then enabled snippets.

import type { TesseraApp } from "./app.svelte";

const THEME_ID = "tessera-community-theme";
const SNIPPET_PREFIX = "tessera-snippet-";

export class ThemeManager {
  private unwatch: (() => void) | null = null;

  constructor(private readonly app: TesseraApp) {}

  private get dir() {
    return this.app.vault.configDir;
  }

  /** Installed themes: folders with theme.css (current format) or legacy Name.css files. */
  async listThemes(): Promise<string[]> {
    const a = this.app.vault.adapter;
    const root = `${this.dir}/themes`;
    if (!(await a.exists(root))) return [];
    const l = await a.list(root);
    const names = new Set<string>();
    for (const f of l.folders) {
      if (await a.exists(`${f}/theme.css`)) names.add(f.slice(root.length + 1));
    }
    for (const f of l.files) if (f.endsWith(".css")) names.add(f.slice(root.length + 1, -4));
    return [...names].sort((x, y) => x.localeCompare(y));
  }

  async listSnippets(): Promise<string[]> {
    const a = this.app.vault.adapter;
    const root = `${this.dir}/snippets`;
    if (!(await a.exists(root))) return [];
    return (await a.list(root)).files
      .filter((f) => f.endsWith(".css"))
      .map((f) => f.slice(root.length + 1, -4))
      .sort((x, y) => x.localeCompare(y));
  }

  private async readTheme(name: string): Promise<string | null> {
    const a = this.app.vault.adapter;
    for (const p of [`${this.dir}/themes/${name}/theme.css`, `${this.dir}/themes/${name}.css`]) {
      if (await a.exists(p)) return a.read(p);
    }
    return null;
  }

  /** Apply the theme and snippets from appearance.json. */
  async apply(): Promise<void> {
    const ap = this.app.config.appearance();
    const head = document.head;

    const css = ap.cssTheme ? await this.readTheme(ap.cssTheme).catch(() => null) : null;
    let themeEl = document.getElementById(THEME_ID) as HTMLStyleElement | null;
    if (css) {
      if (!themeEl) {
        themeEl = document.createElement("style");
        themeEl.id = THEME_ID;
        head.append(themeEl);
      }
      if (themeEl.textContent !== css) themeEl.textContent = css;
    } else {
      themeEl?.remove();
    }

    const wanted = new Set(ap.enabledCssSnippets);
    for (const el of [
      ...head.querySelectorAll<HTMLStyleElement>(`style[id^="${SNIPPET_PREFIX}"]`),
    ]) {
      if (!wanted.has(el.dataset["snippet"] ?? "")) el.remove();
    }
    for (const name of ap.enabledCssSnippets) {
      const path = `${this.dir}/snippets/${name}.css`;
      const text = await this.app.vault.adapter.read(path).catch(() => null);
      const id = SNIPPET_PREFIX + encodeURIComponent(name);
      let el = document.getElementById(id) as HTMLStyleElement | null;
      if (text === null) {
        el?.remove();
        continue;
      }
      if (!el) {
        el = document.createElement("style");
        el.id = id;
        el.dataset["snippet"] = name;
        head.append(el); // after the theme, so snippets win
      }
      if (el.textContent !== text) el.textContent = text;
    }
    document.body.classList.toggle("has-community-theme", !!css);
  }

  /** Re-apply when theme or snippet files change on disk (desktop). */
  watch() {
    const a = this.app.vault.adapter;
    if (!a.watch) return;
    const prefix = `${this.dir}/`;
    let timer: ReturnType<typeof setTimeout> | null = null;
    this.unwatch = a.watch((c) => {
      if (!c.path.startsWith(prefix + "themes") && !c.path.startsWith(prefix + "snippets")) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void this.apply();
        this.app.settingsVersion++;
      }, 150);
    });
  }

  dispose() {
    this.unwatch?.();
    document.getElementById(THEME_ID)?.remove();
    for (const el of document.head.querySelectorAll(`style[id^="${SNIPPET_PREFIX}"]`)) el.remove();
    document.body.classList.remove("has-community-theme");
  }
}
