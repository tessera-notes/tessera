// Tabs ("leaves") and which one is active. Each leaf hosts a view that owns its containerEl.

import type { TFile } from "@tessera-notes/core";
import type { TesseraApp } from "./app.svelte";
import { MarkdownView } from "./views/markdown-view";

export interface View {
  readonly type: string;
  readonly containerEl: HTMLElement;
  getDisplayText(): string;
  /** Called once when the view is closed for good. */
  onClose(): Promise<void>;
  onShow?(): void;
  onHide?(): void;
}

export class EmptyView implements View {
  readonly type = "empty";
  readonly containerEl: HTMLElement;
  constructor(onNewNote: () => void) {
    this.containerEl = document.createElement("div");
    this.containerEl.className = "workspace-leaf-content";
    this.containerEl.dataset["type"] = "empty";
    const content = this.containerEl.createDiv("view-content");
    const wrap = content.createDiv("empty-state");
    wrap.createDiv({ cls: "empty-state-title", text: "No file is open" });
    const actions = wrap.createDiv("empty-state-action-list");
    actions.createDiv({ cls: "empty-state-action", text: "Create new note (Ctrl+N)" }, (el) =>
      el.addEventListener("click", onNewNote),
    );
  }
  getDisplayText() {
    return "New tab";
  }
  async onClose() {}
}

let leafIds = 0;

export class Leaf {
  readonly id = `leaf-${++leafIds}`;
  view = $state.raw<View>(null!);
  title = $state("New tab");
  pinned = $state(false);
  /** Files opened in this tab, for back and forward. */
  history: TFile[] = [];
  historyIndex = -1;

  setView(view: View) {
    this.view = view;
    this.title = view.getDisplayText();
  }
}

export interface OpenOptions {
  newLeaf?: boolean;
  /** Set when moving through history, so it is not recorded again. */
  fromHistory?: boolean;
  subpath?: string;
  focusTitle?: boolean;
  mode?: "source" | "preview";
}

export class Workspace {
  leaves = $state<Leaf[]>([]);
  activeId = $state<string | null>(null);
  leftOpen = $state(true);
  leftTab = $state<"files" | "search" | "bookmarks">("files");
  rightOpen = $state(false);
  rightTab = $state<
    "backlinks" | "outgoing" | "tags" | "outline" | "properties" | "bookmarks" | "footnotes"
  >("backlinks");
  /** Recently opened files, most recent first (for the quick switcher). */
  recentFiles = $state.raw<TFile[]>([]);
  /** Bumped when the active file or its title changes. */
  version = $state(0);

  constructor(private readonly app: TesseraApp) {
    this.newTab();
    app.vault.on("rename", () => this.refreshTitles());
    app.vault.on("delete", (f) => {
      for (const leaf of [...this.leaves]) {
        if (leaf.view instanceof MarkdownView && leaf.view.file === f) void this.closeLeaf(leaf);
      }
    });
  }

  get activeLeaf(): Leaf | null {
    return this.leaves.find((l) => l.id === this.activeId) ?? null;
  }

  get activeFile(): TFile | null {
    const v = this.activeLeaf?.view;
    return v instanceof MarkdownView ? v.file : null;
  }

  get activeMarkdownView(): MarkdownView | null {
    const v = this.activeLeaf?.view;
    return v instanceof MarkdownView ? v : null;
  }

  refreshTitles() {
    for (const l of this.leaves) l.title = l.view.getDisplayText();
    this.version++;
  }

  newTab(): Leaf {
    const leaf = new Leaf();
    leaf.setView(new EmptyView(() => void this.app.createNewNote()));
    const idx = this.leaves.findIndex((l) => l.id === this.activeId);
    this.leaves.splice(idx + 1, 0, leaf);
    this.setActive(leaf);
    return leaf;
  }

  setActive(leaf: Leaf) {
    if (this.activeId === leaf.id) return;
    this.activeLeaf?.view.onHide?.();
    this.activeId = leaf.id;
    leaf.view.onShow?.();
    this.version++;
  }

  async openFile(file: TFile, opts: OpenOptions = {}) {
    // Already open in some tab: switch to it unless a new tab was asked for.
    if (!opts.newLeaf) {
      const existing = this.leaves.find(
        (l) => l.view instanceof MarkdownView && l.view.file === file,
      );
      if (existing) {
        this.setActive(existing);
        if (opts.subpath) (existing.view as MarkdownView).scrollToSubpath(opts.subpath);
        return;
      }
    }
    let leaf = this.activeLeaf;
    if (!leaf || opts.newLeaf || leaf.pinned) leaf = this.newTab();
    const current = leaf.view;
    if (current instanceof MarkdownView) {
      await current.openFile(file, opts);
    } else {
      const view = new MarkdownView(this.app, leaf);
      await current.onClose();
      leaf.setView(view);
      await view.openFile(file, opts);
    }
    leaf.title = leaf.view.getDisplayText();
    if (!opts.fromHistory) {
      leaf.history = leaf.history.slice(0, leaf.historyIndex + 1);
      if (leaf.history[leaf.history.length - 1] !== file) leaf.history.push(file);
      leaf.historyIndex = leaf.history.length - 1;
    }
    this.recentFiles = [file, ...this.recentFiles.filter((f) => f !== file)].slice(0, 50);
    this.setActive(leaf);
    this.version++;
  }

  canGo(dir: -1 | 1): boolean {
    const leaf = this.activeLeaf;
    if (!leaf) return false;
    const i = leaf.historyIndex + dir;
    return i >= 0 && i < leaf.history.length;
  }

  async go(dir: -1 | 1) {
    const leaf = this.activeLeaf;
    if (!leaf || !this.canGo(dir)) return;
    let i = leaf.historyIndex + dir;
    // Skip files deleted since they were opened.
    while (
      i >= 0 &&
      i < leaf.history.length &&
      !this.app.vault.getFileByPath(leaf.history[i]!.path)
    )
      i += dir;
    const file = leaf.history[i];
    if (!file) return;
    leaf.historyIndex = i;
    const v = leaf.view;
    if (v instanceof MarkdownView) {
      await v.openFile(file, { fromHistory: true });
      leaf.title = v.getDisplayText();
      this.version++;
    }
  }

  revealSidebar(tab: Workspace["rightTab"]) {
    this.rightTab = tab;
    this.rightOpen = true;
  }

  async closeLeaf(leaf: Leaf) {
    await leaf.view.onClose();
    const idx = this.leaves.indexOf(leaf);
    this.leaves.splice(idx, 1);
    if (this.activeId === leaf.id) {
      const next = this.leaves[Math.min(idx, this.leaves.length - 1)];
      this.activeId = null;
      if (next) this.setActive(next);
    }
    if (this.leaves.length === 0) this.newTab();
    this.version++;
  }

  /** Save unsaved edits in every open note. */
  async flushAll() {
    await Promise.all(
      this.leaves.map((l) => (l.view instanceof MarkdownView ? l.view.flush() : Promise.resolve())),
    );
  }

  closeAll() {
    for (const l of this.leaves) void l.view.onClose();
    this.leaves = [];
  }
}
