// Tabs ("leaves") and which one is active. Each leaf hosts a view that owns its containerEl.

import { phoneLayout } from "./screen.svelte";
import { setIcon } from "./dom";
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
  constructor(
    onNewNote: () => void,
    opts: { phone?: boolean; onGoToFile?: () => void; onToggleLeft?: () => void; onToggleRight?: () => void } = {},
  ) {
    this.containerEl = document.createElement("div");
    this.containerEl.className = "workspace-leaf-content";
    this.containerEl.dataset["type"] = "empty";
    if (opts.phone) {
      // Obsidian's phone header for an empty tab: the sidebar button and "New tab"
      // (the right sidebar button shows with the native interface only).
      const header = this.containerEl.createDiv("view-header mod-empty");
      const button = (parent: HTMLElement, side: "left" | "right", run?: () => void) => {
        const b = parent.createEl("button", {
          cls: `view-action clickable-icon mod-raised sidebar-toggle-button mod-${side}`,
          attr: { "aria-label": `Toggle ${side} sidebar`, type: "button" },
        });
        setIcon(b, `panel-${side}`);
        if (run) b.addEventListener("click", run);
      };
      button(header.createDiv("view-header-left"), "left", opts.onToggleLeft);
      header.createDiv("view-header-title-container").createDiv({ cls: "view-header-title", text: "New tab" });
      button(header, "right", opts.onToggleRight);
    }
    const content = this.containerEl.createDiv("view-content");
    const wrap = content.createDiv("empty-state");
    const actions = wrap.createDiv("empty-state-action-list");
    if (opts.phone) {
      // Obsidian's phone empty tab: two pill buttons, no title.
      const action = (icon: string, text: string, run: () => void) =>
        actions.createDiv({ cls: "empty-state-action", attr: { role: "button", tabindex: "0" } }, (el) => {
          setIcon(el.createSpan("empty-state-action-icon"), icon);
          el.createSpan({ text });
          el.addEventListener("click", run);
        });
      action("square-pen", "New note", onNewNote);
      if (opts.onGoToFile) action("search", "Go to file", opts.onGoToFile);
      return;
    }
    const title = document.createElement("div");
    title.className = "empty-state-title";
    title.textContent = "No file is open";
    wrap.prepend(title);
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
  /** Tabs with the same link group follow each other's file. */
  linkGroup = $state<string | null>(null);
  group: TabGroup | null = null;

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

let nodeIds = 0;

/** A row of tabs with one visible leaf. */
export class TabGroup {
  readonly kind = "tabs";
  readonly id = `tabs-${++nodeIds}`;
  leaves = $state<Leaf[]>([]);
  activeLeafId = $state<string | null>(null);
  parent: Split | null = null;

  get activeLeaf(): Leaf | null {
    return this.leaves.find((l) => l.id === this.activeLeafId) ?? this.leaves[0] ?? null;
  }

  add(leaf: Leaf, index = this.leaves.length) {
    leaf.group = this;
    this.leaves.splice(index, 0, leaf);
  }
}

/** Panes side by side ("vertical", split right) or stacked ("horizontal", split down). */
export class Split {
  readonly kind = "split";
  readonly id = `split-${++nodeIds}`;
  children = $state<(Split | TabGroup)[]>([]);
  /** Relative sizes of the children (flex-grow values). */
  sizes = $state<number[]>([]);
  parent: Split | null = null;

  constructor(readonly direction: "vertical" | "horizontal") {}

  insert(child: Split | TabGroup, index = this.children.length) {
    child.parent = this;
    this.children.splice(index, 0, child);
    this.sizes.splice(index, 0, 1);
    // Keep sizes summing to the number of children so new panes take an equal share.
    const total = this.sizes.reduce((a, b) => a + b, 0);
    const n = this.sizes.length;
    this.sizes = this.sizes.map((x) => (x * n) / total);
  }

  remove(child: Split | TabGroup) {
    const i = this.children.indexOf(child);
    if (i < 0) return;
    this.children.splice(i, 1);
    this.sizes.splice(i, 1);
    child.parent = null;
  }
}

/** Saved layout, written to .obsidian/tessera-workspace.json. */
interface SavedLeaf {
  file?: string;
  mode?: "source" | "preview";
  pinned?: boolean;
  linkGroup?: string | null;
  active?: boolean;
}
type SavedNode =
  | { type: "split"; direction: "vertical" | "horizontal"; sizes: number[]; children: SavedNode[] }
  | { type: "tabs"; leaves: SavedLeaf[]; current: number };
export interface SavedLayout {
  main: SavedNode;
  left: { open: boolean; tab: string };
  right: { open: boolean; tab: string };
}

export class Workspace {
  root = $state.raw<Split>(new Split("vertical"));
  activeId = $state<string | null>(null);
  leftOpen = $state(true);
  leftTab = $state<"files" | "search" | "bookmarks">("files");
  rightOpen = $state(false);
  rightTab = $state<
    "backlinks" | "outgoing" | "tags" | "outline" | "properties" | "bookmarks" | "footnotes"
  >("backlinks");
  /** Recently opened files, most recent first (for the quick switcher). */
  recentFiles = $state.raw<TFile[]>([]);
  /** Bumped when the active file, titles or layout change. */
  version = $state(0);
  private following = false;

  private emptyView() {
    return new EmptyView(() => void this.app.createNewNote(), {
      phone: phoneLayout(this.app.platform.isMobile),
      onGoToFile: () => (this.app.prompt = "switcher"),
      onToggleLeft: () => (this.leftOpen = !this.leftOpen),
      onToggleRight: () => (this.rightOpen = !this.rightOpen),
    });
  }

  constructor(private readonly app: TesseraApp) {
    const tabs = new TabGroup();
    this.root.insert(tabs);
    this.newTab(tabs);
    app.vault.on("rename", () => this.refreshTitles());
    app.vault.on("delete", (f) => {
      for (const leaf of [...this.leaves]) {
        if (leaf.view instanceof MarkdownView && leaf.view.file === f) void this.closeLeaf(leaf);
      }
    });
  }

  // ----- tree helpers -----

  get groups(): TabGroup[] {
    const out: TabGroup[] = [];
    const walk = (n: Split | TabGroup) => {
      if (n instanceof TabGroup) out.push(n);
      else n.children.forEach(walk);
    };
    walk(this.root);
    return out;
  }

  /** Every leaf in the main area, in layout order. */
  get leaves(): Leaf[] {
    return this.groups.flatMap((g) => g.leaves);
  }

  get activeLeaf(): Leaf | null {
    return this.leaves.find((l) => l.id === this.activeId) ?? null;
  }

  get activeGroup(): TabGroup {
    return this.activeLeaf?.group ?? this.groups[0]!;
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

  // ----- tabs -----

  newTab(group: TabGroup = this.activeGroup): Leaf {
    const leaf = new Leaf();
    leaf.setView(this.emptyView());
    const idx = group.leaves.findIndex((l) => l.id === this.activeId);
    group.add(leaf, idx < 0 ? group.leaves.length : idx + 1);
    this.setActive(leaf);
    return leaf;
  }

  setActive(leaf: Leaf) {
    const group = leaf.group;
    if (group && group.activeLeafId !== leaf.id) {
      group.activeLeaf?.view.onHide?.();
      group.activeLeafId = leaf.id;
      leaf.view.onShow?.();
    }
    if (this.activeId === leaf.id) return;
    this.activeId = leaf.id;
    this.version++;
  }

  async openFile(file: TFile, opts: OpenOptions = {}) {
    // Already open in a tab of the current group: switch to it unless a new tab was asked for.
    if (!opts.newLeaf) {
      const existing = this.activeGroup.leaves.find(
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
    await this.openInLeaf(leaf, file, opts);
    this.setActive(leaf);
    this.version++;
    // Linked tabs follow.
    if (leaf.linkGroup && !this.following) {
      this.following = true;
      try {
        for (const other of this.leaves) {
          if (other !== leaf && other.linkGroup === leaf.linkGroup) {
            await this.openInLeaf(other, file, { mode: opts.mode });
          }
        }
      } finally {
        this.following = false;
      }
    }
  }

  async openInLeaf(leaf: Leaf, file: TFile, opts: OpenOptions = {}) {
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
    if (leaf.view instanceof MarkdownView) leaf.view.refreshNav();
  }

  /** Whether `leaf` (the active one by default) has a file to go back or forward to. */
  canGo(dir: -1 | 1, leaf: Leaf | null = this.activeLeaf): boolean {
    if (!leaf) return false;
    const i = leaf.historyIndex + dir;
    return i >= 0 && i < leaf.history.length;
  }

  async go(dir: -1 | 1, leaf: Leaf | null = this.activeLeaf) {
    if (!leaf || !this.canGo(dir, leaf)) return;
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
      v.refreshNav();
      this.version++;
    }
  }

  revealSidebar(tab: Workspace["rightTab"]) {
    this.rightTab = tab;
    this.rightOpen = true;
  }

  async closeLeaf(leaf: Leaf) {
    await leaf.view.onClose();
    const group = leaf.group!;
    const idx = group.leaves.indexOf(leaf);
    group.leaves.splice(idx, 1);
    leaf.group = null;
    if (group.leaves.length === 0) {
      if (this.groups.length > 1) this.removeGroup(group);
      else this.newTab(group);
    } else if (group.activeLeafId === leaf.id) {
      group.activeLeafId = group.leaves[Math.min(idx, group.leaves.length - 1)]!.id;
    }
    if (this.activeId === leaf.id) {
      this.activeId = null;
      const next = group.leaves.length ? group.activeLeaf : this.groups[0]!.activeLeaf;
      if (next) this.setActive(next);
    }
    this.version++;
  }

  // ----- splits -----

  /** Split the active pane, opening the same file in the new one (as Obsidian does). */
  async split(direction: "vertical" | "horizontal"): Promise<Leaf> {
    const from = this.activeLeaf;
    const group = this.activeGroup;
    const tabs = new TabGroup();
    const parent = group.parent!;
    if (parent.direction === direction) {
      parent.insert(tabs, parent.children.indexOf(group) + 1);
    } else {
      // Replace the group with a split holding it and the new group.
      const i = parent.children.indexOf(group);
      const size = parent.sizes[i] ?? 1;
      const inner = new Split(direction);
      parent.children[i] = inner;
      inner.parent = parent;
      parent.sizes[i] = size;
      inner.insert(group);
      inner.insert(tabs);
    }
    const leaf = this.newTab(tabs);
    const file = from?.view instanceof MarkdownView ? from.view.file : null;
    if (file) await this.openInLeaf(leaf, file);
    this.version++;
    return leaf;
  }

  private removeGroup(group: TabGroup) {
    const parent = group.parent;
    if (!parent) return;
    parent.remove(group);
    // Collapse splits left with one child.
    let node: Split | null = parent;
    while (node && node !== this.root && node.children.length <= 1) {
      const up: Split | null = node.parent;
      if (!up) break;
      const i = up.children.indexOf(node);
      const only = node.children[0];
      if (only) {
        up.children[i] = only;
        only.parent = up;
      } else {
        up.remove(node);
      }
      node = up;
    }
    if (this.root.children.length === 1 && this.root.children[0] instanceof Split) {
      const inner = this.root.children[0];
      const next = new Split(inner.direction);
      for (const c of inner.children) next.insert(c);
      next.sizes = [...inner.sizes];
      this.root = next;
    }
    this.version++;
  }

  /** Link two tabs so opening a file in one opens it in the other. */
  link(a: Leaf, b: Leaf) {
    const id = a.linkGroup ?? b.linkGroup ?? `link-${Date.now().toString(36)}`;
    a.linkGroup = id;
    b.linkGroup = id;
    this.version++;
  }

  unlink(leaf: Leaf) {
    const id = leaf.linkGroup;
    leaf.linkGroup = null;
    const rest = this.leaves.filter((l) => l.linkGroup === id);
    if (rest.length === 1) rest[0]!.linkGroup = null;
    this.version++;
  }

  // ----- saving and restoring -----

  serialize(): SavedLayout {
    const leafOf = (l: Leaf): SavedLeaf => {
      const v = l.view;
      const out: SavedLeaf = {};
      if (v instanceof MarkdownView && v.file) {
        out.file = v.file.path;
        out.mode = v.mode;
      }
      if (l.pinned) out.pinned = true;
      if (l.linkGroup) out.linkGroup = l.linkGroup;
      if (l.id === this.activeId) out.active = true;
      return out;
    };
    const node = (n: Split | TabGroup): SavedNode =>
      n instanceof TabGroup
        ? {
            type: "tabs",
            leaves: n.leaves.map(leafOf),
            current: Math.max(0, n.leaves.indexOf(n.activeLeaf!)),
          }
        : {
            type: "split",
            direction: n.direction,
            sizes: [...n.sizes],
            children: n.children.map(node),
          };
    return {
      main: node(this.root),
      left: { open: this.leftOpen, tab: this.leftTab },
      right: { open: this.rightOpen, tab: this.rightTab },
    };
  }

  async restore(saved: SavedLayout) {
    const toActivate: Leaf[] = [];
    const build = async (n: SavedNode): Promise<Split | TabGroup | null> => {
      if (n.type === "tabs") {
        const g = new TabGroup();
        for (const sl of n.leaves ?? []) {
          const leaf = new Leaf();
          leaf.setView(this.emptyView());
          g.add(leaf);
          leaf.pinned = !!sl.pinned;
          leaf.linkGroup = sl.linkGroup ?? null;
          const file = sl.file ? this.app.vault.getFileByPath(sl.file) : null;
          if (file) await this.openInLeaf(leaf, file, { mode: sl.mode });
          if (sl.active) toActivate.push(leaf);
        }
        if (!g.leaves.length) return null;
        g.activeLeafId = g.leaves[Math.min(n.current ?? 0, g.leaves.length - 1)]!.id;
        return g;
      }
      const sp = new Split(n.direction === "horizontal" ? "horizontal" : "vertical");
      for (const c of n.children ?? []) {
        const child = await build(c);
        if (child) sp.insert(child);
      }
      if (Array.isArray(n.sizes) && n.sizes.length === sp.children.length) sp.sizes = [...n.sizes];
      return sp.children.length ? sp : null;
    };
    let root = await build(saved.main);
    if (!root) return;
    if (root instanceof TabGroup) {
      const sp = new Split("vertical");
      sp.insert(root);
      root = sp;
    }
    for (const l of this.leaves) void l.view.onClose();
    this.root = root;
    this.activeId = null;
    const first = toActivate[0] ?? this.groups[0]?.activeLeaf;
    if (first) this.setActive(first);
    this.leftOpen = saved.left?.open ?? this.leftOpen;
    if (
      saved.left?.tab === "files" ||
      saved.left?.tab === "search" ||
      saved.left?.tab === "bookmarks"
    )
      this.leftTab = saved.left.tab;
    this.rightOpen = saved.right?.open ?? this.rightOpen;
    const rt = saved.right?.tab as Workspace["rightTab"] | undefined;
    if (rt) this.rightTab = rt;
    this.version++;
  }

  /** Save unsaved edits in every open note. */
  async flushAll() {
    await Promise.all(
      this.leaves.map((l) => (l.view instanceof MarkdownView ? l.view.flush() : Promise.resolve())),
    );
  }

  /** Make open notes of `file` show what was just written to it. */
  async reload(file: TFile) {
    await Promise.all(
      this.leaves.map((l) => (l.view instanceof MarkdownView && l.view.file === file ? l.view.reloadFromDisk() : Promise.resolve())),
    );
  }

  closeAll() {
    for (const l of this.leaves) void l.view.onClose();
    const sp = new Split("vertical");
    this.root = sp;
  }
}
