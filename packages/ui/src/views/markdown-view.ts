// A Markdown note in a tab: editor (Live Preview or Source) and reading view, autosave,
// and handling of changes that arrive from disk.

import {
  mergeText,
  parseProperties,
  processFrontMatter,
  type Properties,
  type TFile,
} from "@tessera-notes/core";
import { mount, unmount } from "svelte";
import PropertiesEditor from "../components/PropertiesEditor.svelte";
import { type EditorHost, type LinkSuggestion, MarkdownEditor } from "@tessera-notes/editor";
import { extractMetadata } from "@tessera-notes/markdown";
import type { TesseraApp } from "../app.svelte";
import { setIcon } from "../dom";
import { ACCESS_NOTICE } from "../sync/access-notice";
import type { Access } from "../sync/sync-controller.svelte";
import { renderEmbed } from "../render/embeds";
import { renderMath } from "../render/math";
import { renderMarkdownInto } from "../render/reading";
import type { Leaf, OpenOptions, View } from "../workspace.svelte";

const SAVE_DELAY = 1000;

export class MarkdownView implements View {
  readonly type = "markdown";
  readonly containerEl: HTMLElement;
  file: TFile | null = null;
  mode: "source" | "preview" = "source";

  private readonly editor: MarkdownEditor;
  private readonly sourceEl: HTMLElement;
  private readonly readingEl: HTMLElement;
  private readonly previewEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly inlineTitleEl: HTMLElement;
  private readonly modeButton: HTMLElement;
  private readonly backButton: HTMLElement;
  /** Escape was pressed while editing the header title. */
  private titleCancelled = false;
  private readonly forwardButton: HTMLElement;
  private readonly accessEl: HTMLElement;
  /** The shared vault's role allows no editing here (reader, or pending). */
  private readOnly = false;
  /** Content as last read from or written to disk. */
  private base = "";
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private unsubscribers: (() => void)[] = [];

  constructor(
    private readonly app: TesseraApp,
    private readonly leaf: Leaf,
  ) {
    const c = (this.containerEl = document.createElement("div"));
    c.className = "workspace-leaf-content";
    c.dataset["type"] = "markdown";

    // Laid out as Obsidian's: back and forward, the title (click to rename),
    // then the reading view button and "More options".
    const header = c.createDiv("view-header");
    const left = header.createDiv("view-header-left");
    // Shown on phones only, as Obsidian's round sidebar button.
    const sidebarToggle = left.createEl("button", {
      cls: "view-action clickable-icon mod-raised sidebar-toggle-button mod-left",
      attr: { "aria-label": "Toggle left sidebar", type: "button" },
    });
    setIcon(sidebarToggle, "panel-left");
    sidebarToggle.addEventListener("click", () => (app.workspace.leftOpen = !app.workspace.leftOpen));
    const nav = left.createDiv("view-header-nav-buttons");
    const navButton = (label: string, icon: string, dir: -1 | 1) => {
      const b = nav.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label, type: "button" } });
      setIcon(b, icon);
      b.addEventListener("click", () => void app.workspace.go(dir, leaf));
      return b;
    };
    this.backButton = navButton("Navigate back", "arrow-left", -1);
    this.forwardButton = navButton("Navigate forward", "arrow-right", 1);
    const titleWrap = header.createDiv("view-header-title-container mod-at-start");
    this.titleEl = titleWrap.createDiv({ cls: "view-header-title", attr: { contenteditable: "true", spellcheck: "false" } });
    this.titleEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.titleEl.blur();
      } else if (e.key === "Escape") {
        // Cancel: put the name back; the blur that follows must not rename.
        e.preventDefault();
        this.titleCancelled = true;
        this.titleEl.textContent = this.getDisplayText();
        this.titleEl.blur();
      }
    });
    this.titleEl.addEventListener("blur", () => void this.commitTitle(this.titleEl));
    const actions = header.createDiv("view-actions mod-raised");
    this.modeButton = actions.createEl("button", { cls: "clickable-icon view-action mod-view-mode", attr: { type: "button" } });
    this.modeButton.addEventListener("click", () => this.toggleMode());
    const more = actions.createEl("button", { cls: "clickable-icon view-action", attr: { "aria-label": "More options", type: "button" } });
    setIcon(more, "more-vertical");
    more.addEventListener("click", (e) => this.showMoreOptions(e));
    // Phones with the native interface only, as Obsidian's Android header.
    const rightToggle = header.createEl("button", {
      cls: "view-action clickable-icon sidebar-toggle-button mod-right",
      attr: { "aria-label": "Toggle right sidebar", type: "button" },
    });
    setIcon(rightToggle, "panel-right");
    rightToggle.addEventListener("click", () => (app.workspace.rightOpen = !app.workspace.rightOpen));

    const content = c.createDiv("view-content");
    this.accessEl = content.createDiv({ cls: "sync-readonly-notice", attr: { role: "status" } });
    // Obsidian's structure: the editor classes on this wrapper, and a .cm-sizer
    // column holding the inline title and the editor, which themes size.
    this.sourceEl = content.createDiv("markdown-source-view-wrapper");
    const sizer = this.sourceEl.createDiv("cm-sizer");
    this.inlineTitleEl = sizer.createDiv({
      cls: "inline-title",
      attr: { contenteditable: "true", spellcheck: "false" },
    });
    this.inlineTitleEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.editor.focus();
      }
    });
    this.inlineTitleEl.addEventListener("blur", () => void this.commitTitle(this.inlineTitleEl));

    const a = app.config.app();
    this.editor = new MarkdownEditor({
      parent: sizer,
      classHost: this.sourceEl,
      doc: "",
      host: this.makeHost(),
      settings: this.editorSettings(),
      onChange: () => this.onEdit(),
    });

    this.readingEl = content.createDiv("markdown-reading-view");
    this.previewEl = this.readingEl.createDiv(
      "markdown-preview-view markdown-rendered node-insert-event allow-fold-headings allow-fold-lists",
    );
    this.mode = a.defaultViewMode;

    const onModify = app.vault.on("modify", (file, info) => {
      if (file === this.file && info.external) void this.onExternalModify();
    });
    const onRename = app.vault.on("rename", (file) => {
      if (file === this.file) this.updateTitle();
    });
    const onSettings = app.config.on("changed", () => this.applySettings());
    this.unsubscribers.push(
      () => app.vault.offref(onModify),
      () => app.vault.offref(onRename),
      () => app.config.offref(onSettings),
      app.sync.onAccess((a) => this.applyAccess(a)),
    );
    this.applyAccess(app.sync.access);
    this.applyMode();
  }

  /** Block typing in a shared vault this account may only read (or not yet
   * edit), with a notice saying why. File operations stay allowed: what a
   * reader changes stays on this device. */
  private applyAccess(access: Access) {
    this.readOnly = access !== "edit";
    this.editor.setReadOnly(this.readOnly);
    this.accessEl.textContent = access === "edit" ? "" : ACCESS_NOTICE[access];
    this.accessEl.style.display = access === "edit" ? "none" : "";
    this.containerEl.classList.toggle("is-readonly", this.readOnly);
  }

  getDisplayText() {
    return this.file?.basename ?? "New tab";
  }

  // ----- opening and saving -----

  async openFile(file: TFile, opts: OpenOptions = {}) {
    if (this.file === file && !opts.subpath) return;
    if (this.file && this.file !== file) await this.flush();
    this.file = file;
    const text = await this.app.vault.read(file);
    // A first snapshot when a note is opened, so earlier content can always be restored.
    void this.app.recovery?.snapshotContent(file.path, text).catch(() => {});
    this.base = text;
    this.dirty = false;
    this.editor.setValue(text);
    if (opts.mode) this.mode = opts.mode;
    this.updateTitle();
    this.applyMode();
    if (opts.subpath) this.scrollToSubpath(opts.subpath);
    if (opts.focusTitle) {
      this.inlineTitleEl.focus();
      document.getSelection()?.selectAllChildren(this.inlineTitleEl);
    }
  }

  private onEdit() {
    this.dirty = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), SAVE_DELAY);
  }

  /** Write unsaved changes now. */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    return this.save();
  }

  private save(): Promise<void> {
    this.saving = this.saving.then(async () => {
      const file = this.file;
      if (!file || !this.dirty) return;
      const data = this.editor.getValue();
      this.dirty = false;
      if (data === this.base) return;
      try {
        await this.app.vault.modify(file, data);
        this.base = data;
      } catch (e) {
        this.dirty = true;
        this.app.notice(`Could not save "${file.name}": ${(e as Error).message}`);
      }
    });
    return this.saving;
  }

  /** Show what was just written to this file by the app itself. */
  reloadFromDisk(): Promise<void> {
    return this.onExternalModify();
  }

  private async onExternalModify() {
    const file = this.file;
    if (!file) return;
    await this.saving;
    const disk = await this.app.vault.read(file);
    if (disk === this.base) return;
    const local = this.editor.getValue();
    if (!this.dirty || local === this.base) {
      this.editor.applyExternal(disk);
      this.base = disk;
      this.dirty = false;
    } else {
      const merged = mergeText(this.base, local, disk);
      if (merged.clean) {
        this.editor.applyExternal(merged.text);
        this.base = disk;
        this.onEdit();
      } else {
        // Keep the local text, and keep the disk version as a conflict copy so nothing is lost.
        const now = new Date();
        const p = (n: number) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}`;
        const folder = file.parent?.path ?? "/";
        const copyPath = this.app.fileManager.getAvailablePath(
          folder,
          `${file.basename} (conflicted copy ${stamp})`,
          "md",
        );
        await this.app.vault.create(copyPath, disk);
        this.app.notice(
          `"${file.basename}" changed on disk while you were editing. Your version was kept; the other is in "${copyPath}".`,
          8000,
        );
        this.base = disk;
        this.onEdit();
      }
    }
    if (this.mode === "preview") this.renderPreview();
  }

  // ----- modes -----

  toggleMode() {
    this.mode = this.mode === "source" ? "preview" : "source";
    this.applyMode();
  }

  setLivePreview(on: boolean) {
    this.editor.setSettings({ livePreview: on });
  }

  get isLivePreview() {
    return this.editor.isLivePreview;
  }

  private applyMode() {
    this.containerEl.dataset["mode"] = this.mode;
    const reading = this.mode === "preview";
    this.sourceEl.style.display = reading ? "none" : "";
    this.readingEl.style.display = reading ? "" : "none";
    setIcon(this.modeButton, reading ? "pencil" : "book-open");
    this.modeButton.setAttribute("aria-label", reading ? "Current view: reading\nClick to edit" : "Current view: editing\nClick to read");
    if (reading) {
      void this.flush();
      this.renderPreview();
    }
  }

  private previewCleanups: (() => void)[] = [];

  private renderPreview() {
    const file = this.file;
    if (!file) return;
    for (const c of this.previewCleanups.splice(0)) c();
    const text = this.editor.getValue();
    const sizer = document.createElement("div");
    sizer.className = "markdown-preview-sizer markdown-preview-section";
    const pusher = sizer.createDiv("markdown-preview-pusher");
    pusher.style.height = "0.1px";
    if (this.app.config.app().showInlineTitle) {
      sizer.createDiv({ cls: "inline-title", text: file.basename });
    }
    const mode = this.app.config.app().propertiesInDocument;
    const props = parseProperties(text);
    if (mode === "visible" && props && Object.keys(props).length) {
      const pe = this.mountProperties(props);
      sizer.append(pe);
      this.previewCleanups.push(() =>
        (pe as HTMLElement & { tesseraDestroy?: () => void }).tesseraDestroy?.(),
      );
    }
    const body = sizer.createDiv();
    renderMarkdownInto(this.app, body, text, file.path, {
      onToggleTask: (i, checked) => this.toggleTask(i, checked),
    });
    this.previewEl.replaceChildren(sizer);
    const cssclasses = extractMetadata(text).frontmatter?.["cssclasses"];
    this.previewEl.className =
      "markdown-preview-view markdown-rendered node-insert-event allow-fold-headings allow-fold-lists" +
      (this.app.config.app().readableLineLength ? " is-readable-line-width" : "") +
      (Array.isArray(cssclasses) ? " " + cssclasses.join(" ") : "");
  }

  private toggleTask(index: number, checked: boolean) {
    if (this.readOnly) return;
    const text = this.editor.getValue();
    const items = (extractMetadata(text).listItems ?? []).filter((l) => l.task !== undefined);
    const item = items[index];
    if (!item) return;
    const line = item.position.start;
    const lineText = text.slice(line.offset, item.position.end.offset);
    const m = /\[(.)\]/.exec(lineText);
    if (!m) return;
    const at = line.offset + m.index + 1;
    const next = text.slice(0, at) + (checked ? "x" : " ") + text.slice(at + 1);
    this.editor.applyExternal(next);
    this.onEdit();
  }

  /** Put the cursor at an offset and scroll there (switches to editing if needed). */
  scrollToOffset(offset: number) {
    if (this.mode === "preview") this.toggleMode();
    const view = this.editor.view;
    view.dispatch({
      selection: { anchor: Math.min(offset, view.state.doc.length) },
      scrollIntoView: true,
    });
    view.focus();
  }

  scrollToSubpath(subpath: string) {
    const cache = this.file && this.app.metadataCache.getFileCache(this.file);
    if (!cache) return;
    let offset: number | undefined;
    if (subpath.startsWith("#^")) offset = cache.blocks?.[subpath.slice(2)]?.position.start.offset;
    else {
      const name = subpath.slice(1).split("#").pop()?.toLowerCase();
      offset = cache.headings?.find((h) => h.heading.toLowerCase() === name)?.position.start.offset;
    }
    if (offset === undefined) return;
    const view = this.editor.view;
    view.dispatch({
      selection: { anchor: Math.min(offset, view.state.doc.length) },
      scrollIntoView: true,
    });
  }

  // ----- title -----

  private updateTitle() {
    if (this.file) this.containerEl.dataset["sourcePath"] = this.file.path;
    const name = this.getDisplayText();
    if (document.activeElement !== this.titleEl) this.titleEl.textContent = name;
    if (document.activeElement !== this.inlineTitleEl) this.inlineTitleEl.textContent = name;
    this.leaf.title = name;
  }

  /** Back and forward show whether this tab has somewhere to go. */
  refreshNav() {
    for (const [b, dir] of [[this.backButton, -1], [this.forwardButton, 1]] as const) {
      const can = this.app.workspace.canGo(dir, this.leaf);
      b.setAttribute("aria-disabled", String(!can));
      b.classList.toggle("is-disabled", !can);
    }
  }

  private showMoreOptions(e: MouseEvent) {
    const app = this.app;
    const file = this.file;
    const run = (id: string) => () => void app.commands.execute(id);
    type Item = { title: string; icon: string; action: () => void; warning?: boolean } | "separator";
    const items: Item[] = [
      this.mode === "preview"
        ? { title: "Edit", icon: "pencil", action: () => this.toggleMode() }
        : { title: "Read", icon: "book-open", action: () => this.toggleMode() },
      { title: this.isLivePreview ? "Source mode" : "Live Preview", icon: "code", action: run("editor:toggle-source") },
      "separator",
    ];
    if (app.commands.canRun("markdown:add-metadata-property")) items.push({ title: "Add file property", icon: "plus-circle", action: run("markdown:add-metadata-property") });
    if (app.commands.canRun("workspace:export-pdf")) items.push({ title: "Export to PDF...", icon: "file-output", action: run("workspace:export-pdf") });
    items.push("separator");
    if (app.commands.canRun("sync:open-history")) items.push({ title: "Open version history", icon: "history", action: run("sync:open-history") });
    if (file) items.push({ title: "Copy path", icon: "link", action: () => void navigator.clipboard.writeText(file.path) });
    items.push("separator", { title: "Reveal file in navigation", icon: "folder-open", action: run("file-explorer:reveal-active-file") });
    if (file && app.platform.showInFolder) {
      items.push("separator", { title: "Show in system explorer", icon: "arrow-up-right", action: () => app.platform.showInFolder!(app.vaultPath, file.path) });
    }
    items.push(
      "separator",
      { title: "Rename...", icon: "pencil", action: () => this.titleEl.focus() },
      { title: "Delete file", icon: "trash-2", warning: true, action: run("app:delete-file") },
    );
    // No separator at the ends or twice in a row.
    const clean = items.filter((it, i, all) => it !== "separator" || (i > 0 && i < all.length - 1 && all[i + 1] !== "separator"));
    app.workspace.setActive(this.leaf);
    app.showMenu(e, clean);
  }

  private async commitTitle(el: HTMLElement) {
    if (el === this.titleEl && this.titleCancelled) {
      this.titleCancelled = false;
      this.updateTitle();
      return;
    }
    const file = this.file;
    const name = el.textContent?.trim() ?? "";
    if (!file || !name || name === file.basename) {
      this.updateTitle();
      return;
    }
    await this.flush();
    await this.app.renameFile(file, name);
    this.updateTitle();
  }

  // ----- settings -----

  private editorSettings() {
    const a = this.app.config.app();
    return {
      livePreview: a.livePreview,
      readableLineLength: a.readableLineLength,
      spellcheck: a.spellcheck,
      showLineNumber: a.showLineNumber,
      foldHeading: a.foldHeading,
      foldIndent: a.foldIndent,
      autoPairBrackets: a.autoPairBrackets,
      autoPairMarkdown: a.autoPairMarkdown,
      smartIndentList: a.smartIndentList,
      useTab: a.useTab,
      tabSize: a.tabSize,
      vimMode: a.vimMode,
    };
  }

  applySettings() {
    this.editor.setSettings(this.editorSettings());
    this.inlineTitleEl.style.display = this.app.config.app().showInlineTitle ? "" : "none";
    if (this.mode === "preview") this.renderPreview();
  }

  // ----- editor host -----

  private makeHost(): EditorHost {
    const app = this.app;
    const src = () => this.file?.path ?? "";
    return {
      sourcePath: src,
      openLink: (l, newLeaf) => void app.openLinkText(l, src(), newLeaf),
      openExternal: (url) => app.platform.openExternal(url),
      linkExists: (l) => app.linkExists(l, src()),
      renderEmbed: (l, alt) =>
        renderEmbed(app, l, alt, src(), 0, (el, md, file, d) =>
          renderMarkdownInto(app, el, md, file.path, { depth: d }),
        ),
      renderMarkdown: (md) => {
        const el = document.createElement("div");
        el.className = "markdown-rendered";
        renderMarkdownInto(app, el, md, src());
        return el;
      },
      renderMath,
      suggestLinks: (q) => this.suggestLinks(q),
      saveAttachment: async (name, data) => {
        const path = app.fileManager.getAvailablePathForAttachment(name, src());
        const file = await app.vault.createBinary(path, data);
        return app.fileManager.generateMarkdownLink(file, src());
      },
      slashCommands: (q) => {
        if (!app.corePluginEnabled("slash-command")) return [];
        const query = q.toLowerCase();
        return app.commands
          .list()
          .filter((c) => c.id !== "command-palette:open" && c.name.toLowerCase().includes(query))
          .slice(0, 30)
          .map((c) => ({ id: c.id, name: c.name, hotkey: app.commands.format(c.id)[0] }));
      },
      runCommand: (id) => void app.commands.execute(id),
      suggestTags: (q) => app.index.suggestTags(q),
      suggestPropertyNames: (q) => app.index.suggestPropertyNames(q),
      suggestPropertyValues: (name, q) => app.index.suggestPropertyValues(name, q),
      propertiesMode: () => app.config.app().propertiesInDocument,
      canRenderProperties: (yaml) => parseProperties(`---\n${yaml}\n---\n`) !== null,
      renderProperties: (yaml) =>
        this.mountProperties(parseProperties(`---\n${yaml}\n---\n`) ?? {}),
      destroyWidget: () => {},
      linkForVaultPath: (path) => {
        const file = app.vault.getFileByPath(path);
        return file ? app.fileManager.generateMarkdownLink(file, src()) : null;
      },
    };
  }

  private suggestLinks(query: string): LinkSuggestion[] {
    const app = this.app;
    const src = this.file?.path ?? "";
    const hash = query.indexOf("#");
    if (hash >= 0) {
      // Headings (or blocks) of a note.
      const notePart = query.slice(0, hash);
      const target = notePart ? app.metadataCache.getFirstLinkpathDest(notePart, src) : this.file;
      if (!target) return [];
      const q = query.slice(hash + 1).toLowerCase();
      const headings = app.metadataCache.getFileCache(target)?.headings ?? [];
      return headings
        .filter((h) => h.heading.toLowerCase().includes(q))
        .slice(0, 50)
        .map((h) => ({
          label: h.heading,
          insert: `${notePart}#${h.heading}`,
          detail: `H${h.level}`,
        }));
    }
    const q = query.toLowerCase();
    const out: (LinkSuggestion & { score: number })[] = [];
    for (const f of app.vault.getFiles()) {
      if (f === this.file) continue;
      const name = f.extension === "md" ? f.basename : f.name;
      const lname = name.toLowerCase();
      let score = -1;
      if (!q) score = f.stat.mtime;
      else if (lname.startsWith(q)) score = 3e15 - lname.length;
      else if (lname.includes(q)) score = 2e15 - lname.length;
      else if (f.path.toLowerCase().includes(q)) score = 1e15 - f.path.length;
      if (score >= 0) {
        const insert = app.metadataCache.fileToLinktext(
          f,
          src,
          true,
          app.config.app().newLinkFormat,
        );
        out.push({ label: name, insert, detail: f.parent?.isRoot() ? "" : f.parent?.path, score });
      }
      // Aliases
      const aliases = app.metadataCache.getFileCache(f)?.frontmatter?.["aliases"];
      for (const alias of Array.isArray(aliases)
        ? aliases
        : typeof aliases === "string"
          ? [aliases]
          : []) {
        if (typeof alias !== "string" || !alias.toLowerCase().includes(q) || !q) continue;
        const insert = app.metadataCache.fileToLinktext(
          f,
          src,
          true,
          app.config.app().newLinkFormat,
        );
        out.push({ label: alias, insert: `${insert}|${alias}`, detail: name, score: 1.5e15 });
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 50);
  }

  // ----- properties -----

  /** Mount a properties editor; the element removes it when the editor drops the widget. */
  mountProperties(props: Properties, focusNew = false): HTMLElement {
    const el = document.createElement("div");
    el.className = "metadata-container-wrapper";
    const component = mount(PropertiesEditor, {
      target: el,
      props: {
        app: this.app,
        properties: props,
        sourcePath: this.file?.path ?? "",
        focusNew,
        onChange: (fn: (p: Properties) => void) => this.updateProperties(fn),
      },
    });
    (el as HTMLElement & { tesseraDestroy?: () => void }).tesseraDestroy = () =>
      void unmount(component);
    return el;
  }

  /** Edit this note's properties; the frontmatter block is rewritten, the body untouched. */
  updateProperties(fn: (p: Properties) => void) {
    if (this.readOnly) {
      this.app.notice("This shared vault is read-only for you.");
      return;
    }
    const next = processFrontMatter(this.editor.getValue(), fn);
    if (next === null) {
      this.app.notice(
        "The properties of this note are not valid YAML, so they cannot be edited here.",
      );
      return;
    }
    this.editor.applyExternal(next);
    this.onEdit();
    if (this.mode === "preview") this.renderPreview();
    this.app.workspace.version++;
  }

  /** Show the properties editor with a new empty property focused. */
  addProperty() {
    if (this.readOnly) return;
    if (this.mode === "preview") this.toggleMode();
    if (!parseProperties(this.editor.getValue())) return;
    // Make sure a (possibly empty) block exists so the widget is shown.
    if (!/^---\r?\n/.test(this.editor.getValue())) {
      this.editor.applyExternal("---\n---\n" + this.editor.getValue());
    }
    requestAnimationFrame(() => {
      this.containerEl.querySelector<HTMLButtonElement>(".metadata-add-button")?.click();
    });
  }

  // ----- lifecycle -----

  onShow() {
    if (this.mode === "source") requestAnimationFrame(() => this.editor.view.requestMeasure());
  }

  onHide() {
    void this.flush();
  }

  focus() {
    if (this.mode === "source") this.editor.focus();
  }

  /** The CodeMirror view when the note is in editing mode, else null. */
  sourceEditorView() {
    return this.mode === "source" ? this.editor.view : null;
  }

  focusTitle() {
    if (this.mode === "preview") this.toggleMode();
    this.inlineTitleEl.focus();
    document.getSelection()?.selectAllChildren(this.inlineTitleEl);
  }

  getEditorValue() {
    return this.editor.getValue();
  }

  async onClose() {
    await this.flush();
    for (const u of this.unsubscribers) u();
    this.editor.destroy();
  }
}
