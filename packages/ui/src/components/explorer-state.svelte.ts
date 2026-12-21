import type { TAbstractFile } from "@tessera-notes/core";
import { SvelteSet } from "svelte/reactivity";
import type { SortOrder } from "./explorer";

export class ExplorerState {
  expanded = new SvelteSet<string>(["/"]);
  sortOrder = $state<SortOrder>("alphabetical");
  renaming = $state<string | null>(null);
  dragging = $state.raw<TAbstractFile | null>(null);
  version = $state(0);
  /** Called after a file is opened from the tree (closes the drawer on mobile). */
  onOpen: (() => void) | null = null;

  toggle(path: string) {
    if (this.expanded.has(path)) this.expanded.delete(path);
    else this.expanded.add(path);
  }

  collapseAll() {
    this.expanded.clear();
    this.expanded.add("/");
  }
}
