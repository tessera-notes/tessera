// Page previews: hover a link (with Ctrl/Cmd in the editor, as Obsidian does by default) or
// long-press it on a phone to see the note without opening it.

import { parseLinktext } from "@tessera-notes/markdown";
import type { TesseraApp } from "./app.svelte";
import { sliceSubpath } from "./render/embeds";
import { renderMarkdownInto } from "./render/reading";

const SHOW_DELAY = 300;
const HIDE_DELAY = 300;

export function installHoverPreview(app: TesseraApp, root: HTMLElement): () => void {
  let popover: HTMLElement | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let currentTarget: HTMLElement | null = null;

  const linkOf = (el: EventTarget | null) =>
    (el as HTMLElement | null)?.closest?.<HTMLElement>("[data-tessera-link], a.internal-link") ??
    null;

  const linktextOf = (el: HTMLElement) => el.dataset["tesseraLink"] ?? el.dataset["href"] ?? "";

  const sourcePathOf = (el: HTMLElement) =>
    el.closest<HTMLElement>("[data-source-path]")?.dataset["sourcePath"] ??
    app.workspace.activeFile?.path ??
    "";

  function hide() {
    popover?.remove();
    popover = null;
    currentTarget = null;
  }

  async function show(target: HTMLElement) {
    const linktext = linktextOf(target);
    const sourcePath = sourcePathOf(target);
    const { path, subpath } = parseLinktext(linktext);
    const file = path
      ? app.metadataCache.getFirstLinkpathDest(path, sourcePath)
      : app.vault.getFileByPath(sourcePath);
    hide();
    currentTarget = target;
    const pop = document.createElement("div");
    pop.className = "popover hover-popover";
    const embed = pop.createDiv("markdown-embed is-loaded");
    const content = embed.createDiv("markdown-embed-content");
    const view = content.createDiv("markdown-preview-view markdown-rendered");
    if (!file) {
      view.createDiv({
        cls: "popover-unresolved",
        text: `"${path}" does not exist yet. Click the link to create it.`,
      });
    } else if (file.extension !== "md") {
      renderMarkdownInto(
        app,
        view,
        `![[${app.metadataCache.fileToLinktext(file, sourcePath, false)}]]`,
        sourcePath,
      );
    } else {
      const text = await app.vault.cachedRead(file);
      if (currentTarget !== target) return;
      renderMarkdownInto(app, view, sliceSubpath(app, file, text, subpath) || text, file.path, {
        depth: 1,
      });
    }
    pop.addEventListener("mouseenter", () => hideTimer && clearTimeout(hideTimer));
    pop.addEventListener("mouseleave", scheduleHide);
    document.body.append(pop);
    popover = pop;
    position(pop, target);
  }

  function position(pop: HTMLElement, target: HTMLElement) {
    const r = target.getBoundingClientRect();
    const w = Math.min(450, window.innerWidth - 16);
    pop.style.width = `${w}px`;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    const below = window.innerHeight - r.bottom;
    pop.style.left = `${left}px`;
    if (below > 260 || below > r.top) {
      pop.style.top = `${r.bottom + 6}px`;
      pop.style.maxHeight = `${below - 16}px`;
    } else {
      pop.style.bottom = `${window.innerHeight - r.top + 6}px`;
      pop.style.maxHeight = `${r.top - 16}px`;
    }
  }

  function scheduleHide() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, HIDE_DELAY);
  }

  const onOver = (e: MouseEvent) => {
    const link = linkOf(e.target);
    if (!link || app.platform.isMobile) return;
    if (hideTimer) clearTimeout(hideTimer);
    // In the editor a modifier is needed, so hovering while writing does not pop things up.
    const inEditor = !!link.closest(".cm-editor");
    if (inEditor && !(e.ctrlKey || e.metaKey)) return;
    if (link === currentTarget) return;
    if (showTimer) clearTimeout(showTimer);
    showTimer = setTimeout(() => void show(link), SHOW_DELAY);
  };
  const onOut = (e: MouseEvent) => {
    if (!linkOf(e.target)) return;
    if (showTimer) clearTimeout(showTimer);
    if (popover) scheduleHide();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") hide();
  };
  // Long-press on phones opens the preview instead of the text selection menu.
  const onContext = (e: MouseEvent) => {
    if (!app.platform.isMobile) return;
    const link = linkOf(e.target);
    if (!link) return;
    e.preventDefault();
    void show(link);
  };
  const onDown = (e: Event) => {
    if (popover && !popover.contains(e.target as Node)) hide();
  };

  root.addEventListener("mouseover", onOver);
  root.addEventListener("mouseout", onOut);
  root.addEventListener("contextmenu", onContext);
  document.addEventListener("keydown", onKey);
  document.addEventListener("pointerdown", onDown, true);
  return () => {
    hide();
    root.removeEventListener("mouseover", onOver);
    root.removeEventListener("mouseout", onOut);
    root.removeEventListener("contextmenu", onContext);
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("pointerdown", onDown, true);
  };
}
